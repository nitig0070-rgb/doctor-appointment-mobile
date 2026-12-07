import { AppState, type AppStateStatus } from "react-native";
import { loadMobileEnv } from "@/constants/env";
import type { MobilePortalApi } from "@/services/api/portalApi";
import type { SecureSessionManager } from "@/services/auth/secureSession";
import type { AppStateMonitorAdapter } from "@/services/sync/syncEngine";

const HEARTBEAT_INTERVAL_MS = 25_000;
const POLL_FALLBACK_INTERVAL_MS = 25_000;
const BASE_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 30_000;
const MAX_SEEN_EVENT_IDS = 500;

export interface WebSocketLike {
  readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data?: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface RealtimeNotificationEvent {
  type: string;
  notificationId?: string;
  appointmentId?: string;
  category?: string;
  [key: string]: unknown;
}

export interface RealtimeStateSnapshot {
  connected: boolean;
  reconnecting: boolean;
  lastError?: string;
}

function defaultWebSocketFactory(url: string): WebSocketLike {
  return new WebSocket(url) as unknown as WebSocketLike;
}

function defaultAppStateAdapter(): AppStateMonitorAdapter {
  return {
    addEventListener: (listener: (status: AppStateStatus) => void) => {
      const sub = AppState.addEventListener("change", listener);
      return () => sub.remove();
    },
  };
}

/**
 * Ticket-authenticated WebSocket client:
 * - Exchanges Bearer auth for a short-lived single-use ticket (`POST /realtime/ws-ticket`).
 * - Appends `?ticket=...` ONLY (never puts Cognito JWTs in WebSocket URLs).
 * - Deduplicates repeated event IDs, closes on background/logout, and uses bounded reconnect backoff
 *   plus 25s foreground polling fallback only while disconnected.
 */
export class MobileRealtimeClient {
  private readonly portalApi: Pick<MobilePortalApi, "issueWebSocketTicket">;
  private readonly session: SecureSessionManager;
  private readonly wsFactory: WebSocketFactory;
  private readonly appState: AppStateMonitorAdapter;
  private readonly onEvent: (event: RealtimeNotificationEvent) => void;
  private readonly onPollFallback: () => Promise<void>;
  private readonly randomFloat: () => number;

  private ws: WebSocketLike | null = null;
  private isStarted = false;
  private isBackgrounded = false;
  private generation = 0;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribeAppState: (() => void) | null = null;
  private readonly seenIds: string[] = [];
  private readonly seenIdSet = new Set<string>();
  private readonly listeners = new Set<(state: RealtimeStateSnapshot) => void>();

  private state: RealtimeStateSnapshot = {
    connected: false,
    reconnecting: false,
  };

  constructor(deps: {
    portalApi: Pick<MobilePortalApi, "issueWebSocketTicket">;
    sessionManager: SecureSessionManager;
    onEvent: (event: RealtimeNotificationEvent) => void;
    onPollFallback: () => Promise<void>;
    wsFactory?: WebSocketFactory;
    appStateMonitor?: AppStateMonitorAdapter;
    randomFloat?: () => number;
  }) {
    this.portalApi = deps.portalApi;
    this.session = deps.sessionManager;
    this.onEvent = deps.onEvent;
    this.onPollFallback = deps.onPollFallback;
    this.wsFactory = deps.wsFactory ?? defaultWebSocketFactory;
    this.appState = deps.appStateMonitor ?? defaultAppStateAdapter();
    this.randomFloat = deps.randomFloat ?? (() => Math.random());

    this.session.registerCleanupHooks({
      pauseRealtimeAndSync: async () => {
        this.stop();
      },
    });
  }

  subscribe(listener: (state: RealtimeStateSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener({ ...this.state });
    return () => {
      this.listeners.delete(listener);
    };
  }

  getState(): RealtimeStateSnapshot {
    return { ...this.state };
  }

  private emit(patch: Partial<RealtimeStateSnapshot>): void {
    this.state = { ...this.state, ...patch };
    const copy = { ...this.state };
    for (const listener of this.listeners) {
      listener(copy);
    }
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private closeActiveSocket(code = 1000, reason = "Client closed"): void {
    const active = this.ws;
    this.ws = null;
    if (active) {
      active.onopen = null;
      active.onmessage = null;
      active.onerror = null;
      active.onclose = null;
      try {
        active.close(code, reason);
      } catch {
        // Ignore close errors on torn-down socket
      }
    }
  }

  private ensurePollingFallbackRunning(): void {
    if (
      !this.isStarted ||
      this.isBackgrounded ||
      this.state.connected ||
      this.pollTimer !== null
    ) {
      return;
    }
    this.pollTimer = setInterval(() => {
      if (
        !this.isStarted ||
        this.isBackgrounded ||
        this.state.connected ||
        !this.session.hasTokens() ||
        this.session.isWipePending()
      ) {
        return;
      }
      void this.onPollFallback().catch(() => undefined);
    }, POLL_FALLBACK_INTERVAL_MS);
  }

  private stopPollingFallback(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private rememberEventId(eventId: string): boolean {
    if (this.seenIdSet.has(eventId)) {
      return false;
    }
    this.seenIdSet.add(eventId);
    this.seenIds.push(eventId);
    if (this.seenIds.length > MAX_SEEN_EVENT_IDS) {
      const oldest = this.seenIds.shift();
      if (oldest) {
        this.seenIdSet.delete(oldest);
      }
    }
    return true;
  }

  start(): void {
    if (this.isStarted) return;
    if (!this.session.hasTokens() || this.session.isWipePending()) return;
    const profile = this.session.getAuthoritativeProfile();
    if (!profile || profile.role === "ADMIN") return;

    this.isStarted = true;
    this.isBackgrounded = false;
    this.generation += 1;
    this.reconnectAttempt = 0;

    this.unsubscribeAppState = this.appState.addEventListener((nextStatus) => {
      if (!this.isStarted) return;
      if (nextStatus === "active") {
        this.isBackgrounded = false;
        void this.connectInternal(this.generation);
      } else {
        this.isBackgrounded = true;
        this.clearTimers();
        this.closeActiveSocket(1000, "App backgrounded");
        this.emit({ connected: false, reconnecting: false });
      }
    });

    void this.connectInternal(this.generation);
  }

  stop(): void {
    this.isStarted = false;
    this.generation += 1;
    this.clearTimers();
    this.closeActiveSocket(1000, "Session stopped");
    this.unsubscribeAppState?.();
    this.unsubscribeAppState = null;
    this.seenIds.length = 0;
    this.seenIdSet.clear();
    this.emit({ connected: false, reconnecting: false, lastError: undefined });
  }

  private async connectInternal(expectedGen: number): Promise<void> {
    if (
      !this.isStarted ||
      this.isBackgrounded ||
      this.generation !== expectedGen ||
      !this.session.hasTokens() ||
      this.session.isWipePending()
    ) {
      return;
    }

    const profile = this.session.getAuthoritativeProfile();
    if (!profile || profile.role === "ADMIN") {
      this.stop();
      return;
    }

    if (this.ws) return;

    try {
      const ticketRes = await this.portalApi.issueWebSocketTicket();
      if (
        !this.isStarted ||
        this.isBackgrounded ||
        this.generation !== expectedGen ||
        !this.session.hasTokens() ||
        this.session.isWipePending()
      ) {
        return;
      }

      let wsBase: string | undefined;
      try {
        wsBase = loadMobileEnv({
          apiBaseUrl: process.env.EXPO_PUBLIC_API_BASE_URL ?? "https://api.example.com",
          wsEndpoint: ticketRes.wsEndpoint,
        }).wsEndpoint;
      } catch {
        wsBase = ticketRes.wsEndpoint;
      }

      if (!wsBase) {
        this.ensurePollingFallbackRunning();
        return;
      }

      const separator = wsBase.includes("?") ? "&" : "?";
      const wsUrl = `${wsBase}${separator}ticket=${encodeURIComponent(ticketRes.ticket)}`;

      const socket = this.wsFactory(wsUrl);
      this.ws = socket;

      socket.onopen = () => {
        if (this.generation !== expectedGen || this.ws !== socket) return;
        this.reconnectAttempt = 0;
        this.stopPollingFallback();
        this.emit({ connected: true, reconnecting: false, lastError: undefined });

        this.heartbeatTimer = setInterval(() => {
          if (this.ws === socket && socket.readyState === 1) {
            try {
              socket.send(JSON.stringify({ type: "ping" }));
            } catch {
              // Close handler will manage reconnect
            }
          }
        }, HEARTBEAT_INTERVAL_MS);
      };

      socket.onmessage = (msg) => {
        if (this.generation !== expectedGen || this.ws !== socket) return;
        if (typeof msg.data !== "string") return;
        try {
          const parsed = JSON.parse(msg.data) as RealtimeNotificationEvent;
          if (!parsed || typeof parsed.type !== "string") return;
          if (parsed.type === "pong") return;

          const dedupeKey =
            typeof parsed.notificationId === "string" && parsed.notificationId
              ? `notif:${parsed.notificationId}:${parsed.type}`
              : typeof parsed.eventId === "string" && parsed.eventId
                ? `evt:${parsed.eventId}`
                : null;
          if (dedupeKey && !this.rememberEventId(dedupeKey)) {
            return;
          }
          this.onEvent(parsed);
        } catch {
          // Ignore malformed frame
        }
      };

      socket.onerror = () => {
        if (this.generation !== expectedGen || this.ws !== socket) return;
        this.emit({ lastError: "Realtime connection interrupted." });
      };

      socket.onclose = () => {
        if (this.ws === socket) {
          this.ws = null;
        }
        if (this.heartbeatTimer !== null) {
          clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        this.emit({ connected: false });

        if (
          this.isStarted &&
          !this.isBackgrounded &&
          this.generation === expectedGen &&
          this.session.hasTokens() &&
          !this.session.isWipePending()
        ) {
          this.ensurePollingFallbackRunning();
          this.scheduleReconnect(expectedGen);
        }
      };
    } catch (err) {
      this.emit({
        connected: false,
        lastError:
          err instanceof Error ? err.message : "Failed connecting realtime channel.",
      });
      this.ensurePollingFallbackRunning();
      this.scheduleReconnect(expectedGen);
    }
  }

  private scheduleReconnect(expectedGen: number): void {
    if (
      !this.isStarted ||
      this.isBackgrounded ||
      this.generation !== expectedGen ||
      this.reconnectTimer !== null
    ) {
      return;
    }

    this.reconnectAttempt += 1;
    const exp = Math.min(
      BASE_RECONNECT_MS * Math.pow(2, this.reconnectAttempt - 1),
      MAX_RECONNECT_MS
    );
    const jitter = Math.round(exp * 0.2 * this.randomFloat());
    this.emit({ reconnecting: true });

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectInternal(expectedGen);
    }, exp + jitter);
  }
}
