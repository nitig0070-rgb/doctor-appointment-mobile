import NetInfo, { type NetInfoState } from "@react-native-community/netinfo";
import { AppState, type AppStateStatus } from "react-native";
import {
  CacheAuthorizationError,
  type CreateAppointmentQueuePayload,
  type MobileOfflineRepositories,
  type NotificationToggleQueuePayload,
  type SyncQueueItemRecord,
} from "@/database";
import { ApiClientError } from "@/services/api/apiClient";
import type { MobilePortalApi } from "@/services/api/portalApi";
import type { MobileAuthApi } from "@/services/auth/authApi";
import type { SecureSessionManager } from "@/services/auth/secureSession";
import type { SanitizedNotificationView } from "@/types/api";

export const MAX_SYNC_RETRY_ATTEMPTS = 3;
export const MAX_MARK_ALL_READ_BATCHES = 10;
const BASE_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 120_000;
const MAX_DELTA_PAGES = 20;

export interface NetworkMonitorAdapter {
  fetch(): Promise<{ isConnected: boolean | null; isInternetReachable?: boolean | null }>;
  addEventListener(
    listener: (state: {
      isConnected: boolean | null;
      isInternetReachable?: boolean | null;
    }) => void
  ): () => void;
}

export interface AppStateMonitorAdapter {
  addEventListener(listener: (status: AppStateStatus) => void): () => void;
}

export interface SyncEngineSnapshot {
  isOnline: boolean;
  isSyncing: boolean;
  authPaused: boolean;
  pendingCount: number;
  failedCount: number;
  lastSyncedAt?: string;
  lastError?: string;
}

export interface SyncFlushReport {
  skipped: boolean;
  reason?: "offline" | "unauthenticated" | "auth_paused" | "stopped";
  processed: number;
  succeeded: number;
  retried: number;
  failed: number;
  authStopped: boolean;
}

function defaultNetworkMonitor(): NetworkMonitorAdapter {
  return {
    fetch: () => NetInfo.fetch(),
    addEventListener: (listener) =>
      NetInfo.addEventListener((state: NetInfoState) => listener(state)),
  };
}

function defaultAppStateMonitor(): AppStateMonitorAdapter {
  return {
    addEventListener: (listener) => {
      const sub = AppState.addEventListener("change", listener);
      return () => sub.remove();
    },
  };
}

function isStateOnline(state: {
  isConnected: boolean | null;
  isInternetReachable?: boolean | null;
}): boolean {
  if (state.isConnected === false) return false;
  if (state.isInternetReachable === false) return false;
  return Boolean(state.isConnected);
}

function isTransientSyncError(err: unknown): boolean {
  if (!(err instanceof ApiClientError)) {
    return false;
  }
  if (err.isNetworkError || err.isTimeout) return true;
  if (err.status === 408 || err.status === 429) return true;
  return err.status >= 500;
}

function computeBoundedBackoffMs(
  retryAttempt: number,
  retryAfterSeconds: number | undefined,
  randomFloat: () => number
): number {
  const exponential = BASE_BACKOFF_MS * Math.pow(3, Math.max(retryAttempt - 1, 0));
  const jitter = Math.round(exponential * 0.2 * Math.max(0, Math.min(1, randomFloat())));
  const computed = exponential + jitter;
  const serverFloor =
    typeof retryAfterSeconds === "number" && retryAfterSeconds > 0
      ? retryAfterSeconds * 1000
      : 0;
  return Math.min(Math.max(computed, serverFloor), MAX_BACKOFF_MS);
}

export class OfflineSyncEngine {
  private readonly repos: MobileOfflineRepositories;
  private readonly portalApi: MobilePortalApi;
  private readonly authApi: Pick<MobileAuthApi, "getMe">;
  private readonly session: SecureSessionManager;
  private readonly network: NetworkMonitorAdapter;
  private readonly appState: AppStateMonitorAdapter;
  private readonly nowMs: () => number;
  private readonly randomFloat: () => number;

  private isStarted = false;
  private syncGeneration = 0;
  private inFlightFlush: Promise<SyncFlushReport> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeNetInfo: (() => void) | null = null;
  private unsubscribeAppState: (() => void) | null = null;
  private readonly listeners = new Set<(snapshot: SyncEngineSnapshot) => void>();

  private snapshot: SyncEngineSnapshot = {
    isOnline: true,
    isSyncing: false,
    authPaused: false,
    pendingCount: 0,
    failedCount: 0,
  };

  constructor(deps: {
    repos: MobileOfflineRepositories;
    portalApi: MobilePortalApi;
    authApi: Pick<MobileAuthApi, "getMe">;
    sessionManager: SecureSessionManager;
    networkMonitor?: NetworkMonitorAdapter;
    appStateMonitor?: AppStateMonitorAdapter;
    nowMs?: () => number;
    randomFloat?: () => number;
  }) {
    this.repos = deps.repos;
    this.portalApi = deps.portalApi;
    this.authApi = deps.authApi;
    this.session = deps.sessionManager;
    this.network = deps.networkMonitor ?? defaultNetworkMonitor();
    this.appState = deps.appStateMonitor ?? defaultAppStateMonitor();
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.randomFloat = deps.randomFloat ?? (() => Math.random());

    // Pause and cancel active timers during fail-closed logout BEFORE DB wipe runs.
    this.session.registerCleanupHooks({
      pauseRealtimeAndSync: async () => {
        await this.pauseAndResetOnLogout();
      },
    });
  }

  subscribe(listener: (snapshot: SyncEngineSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener({ ...this.snapshot });
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): SyncEngineSnapshot {
    return { ...this.snapshot };
  }

  private emit(patch: Partial<SyncEngineSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    const copy = { ...this.snapshot };
    for (const listener of this.listeners) {
      listener(copy);
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  async refreshCounts(): Promise<void> {
    if (!this.session.hasTokens() || this.session.isWipePending()) {
      this.emit({ pendingCount: 0, failedCount: 0 });
      return;
    }
    try {
      const counts = await this.repos.syncQueue.getQueueCounts();
      this.emit({
        pendingCount: counts.pending + counts.syncing,
        failedCount: counts.failed,
      });
    } catch {
      // Ignore transient count errors while uninitialized/logging out
    }
  }

  async start(): Promise<void> {
    if (this.isStarted) return;
    this.isStarted = true;
    this.syncGeneration += 1;

    try {
      const state = await this.network.fetch();
      this.emit({ isOnline: isStateOnline(state), authPaused: false });
    } catch {
      // Keep default state until listener updates
    }

    this.unsubscribeNetInfo = this.network.addEventListener((state) => {
      const online = isStateOnline(state);
      const wasOnline = this.snapshot.isOnline;
      this.emit({ isOnline: online });
      if (online && !wasOnline) {
        void this.flushNow();
      } else if (!online) {
        this.clearRetryTimer();
      }
    });

    this.unsubscribeAppState = this.appState.addEventListener((status) => {
      if (status === "active" && this.snapshot.isOnline) {
        void this.flushNow();
      }
    });

    if (this.session.hasTokens() && !this.session.isWipePending()) {
      try {
        await this.repos.syncQueue.recoverStuckSyncingItems();
      } catch {
        // Ignore if not yet hydrated
      }
      await this.refreshCounts();
      if (this.snapshot.isOnline) {
        void this.flushNow();
      }
    }
  }

  async stop(): Promise<void> {
    this.isStarted = false;
    this.syncGeneration += 1;
    this.clearRetryTimer();
    this.unsubscribeNetInfo?.();
    this.unsubscribeNetInfo = null;
    this.unsubscribeAppState?.();
    this.unsubscribeAppState = null;

    if (this.inFlightFlush) {
      await this.inFlightFlush.catch(() => undefined);
    }
  }

  async pauseAndResetOnLogout(): Promise<void> {
    await this.stop();
    this.emit({
      isSyncing: false,
      authPaused: false,
      pendingCount: 0,
      failedCount: 0,
      lastError: undefined,
    });
  }

  /**
   * Single-flight queue processor:
   * - Serializes all flush calls to prevent concurrent workers / duplicate sends.
   * - Revalidates authoritative `/me` before EACH mutation.
   * - Aborts cleanly on logout, account switch, offline drop, or 401 expiry.
   */
  async flushNow(): Promise<SyncFlushReport> {
    if (this.inFlightFlush) {
      return this.inFlightFlush;
    }

    const expectedGen = this.syncGeneration;
    const promise = this.runFlushInternal(expectedGen).finally(() => {
      if (this.inFlightFlush === promise) {
        this.inFlightFlush = null;
      }
    });
    this.inFlightFlush = promise;
    return promise;
  }

  private async revertSyncingSafely(queueId: string): Promise<void> {
    try {
      await this.repos.syncQueue.revertSyncingItemToPending(queueId);
    } catch {
      // Session may already be cleared on fail-closed logout
    }
  }

  private async revalidateOwnerSession(
    expectedOwnerUserId: string,
    expectedGen: number
  ): Promise<"ok" | "transient" | "auth_stopped"> {
    let liveMe;
    try {
      liveMe = await this.authApi.getMe();
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        this.emit({
          authPaused: true,
          lastError: "Session expired. Please sign in again to resume sync.",
        });
        return "auth_stopped";
      }
      if (err instanceof ApiClientError && err.status === 403) {
        this.emit({ authPaused: true, lastError: err.message });
        return "auth_stopped";
      }
      if (isTransientSyncError(err)) {
        this.emit({
          lastError:
            err instanceof Error ? err.message : "Network unavailable during sync.",
        });
        return "transient";
      }
      this.emit({
        authPaused: true,
        lastError:
          err instanceof Error ? err.message : "Authentication verification failed.",
      });
      return "auth_stopped";
    }

    if (
      this.syncGeneration !== expectedGen ||
      !this.session.hasTokens() ||
      this.session.isWipePending()
    ) {
      return "auth_stopped";
    }

    // Prevent cross-user execution after rapid account switching
    if (liveMe.userId !== expectedOwnerUserId) {
      this.emit({
        authPaused: true,
        lastError: "Account mismatch detected; paused sync cleanly.",
      });
      return "auth_stopped";
    }

    return "ok";
  }

  private async runFlushInternal(expectedGen: number): Promise<SyncFlushReport> {
    this.clearRetryTimer();

    if (!this.snapshot.isOnline) {
      return {
        skipped: true,
        reason: "offline",
        processed: 0,
        succeeded: 0,
        retried: 0,
        failed: 0,
        authStopped: false,
      };
    }

    if (!this.session.hasTokens() || this.session.isWipePending()) {
      return {
        skipped: true,
        reason: "unauthenticated",
        processed: 0,
        succeeded: 0,
        retried: 0,
        failed: 0,
        authStopped: false,
      };
    }

    this.emit({ isSyncing: true, authPaused: false, lastError: undefined });

    let processed = 0;
    let succeeded = 0;
    let retried = 0;
    let failed = 0;
    let authStopped = false;
    let touchedAppointments = false;
    let touchedNotifications = false;

    try {
      await this.repos.syncQueue.recoverStuckSyncingItems();

      while (this.syncGeneration === expectedGen && this.snapshot.isOnline) {
        if (!this.session.hasTokens() || this.session.isWipePending()) {
          break;
        }

        const readyItems = await this.repos.syncQueue.listReadyPendingItems(
          new Date(this.nowMs()).toISOString()
        );
        if (readyItems.length === 0) {
          break;
        }

        const item = readyItems[0];

        // Mandatory per-operation authoritative /me revalidation
        const sessionCheck = await this.revalidateOwnerSession(
          item.ownerUserId,
          expectedGen
        );
        if (sessionCheck === "transient") {
          break;
        }
        if (sessionCheck === "auth_stopped") {
          authStopped = true;
          break;
        }

        const claimed = await this.repos.syncQueue.markQueueItemSyncing(
          item.queueId
        );
        if (!claimed) {
          continue;
        }

        processed += 1;
        const outcome = await this.dispatchClaimedItem(claimed, expectedGen);

        if (outcome === "succeeded") {
          succeeded += 1;
          if (claimed.entityType === "APPOINTMENT") touchedAppointments = true;
          if (claimed.entityType === "NOTIFICATION") touchedNotifications = true;
        } else if (outcome === "retried") {
          retried += 1;
        } else if (outcome === "failed") {
          failed += 1;
        } else if (outcome === "auth_stopped") {
          authStopped = true;
          break;
        }
      }

      if (
        succeeded > 0 &&
        !authStopped &&
        this.syncGeneration === expectedGen &&
        this.snapshot.isOnline &&
        this.session.hasTokens() &&
        !this.session.isWipePending()
      ) {
        await this.refreshServerCachesAfterSync({
          appointments: touchedAppointments,
          notifications: touchedNotifications,
        });
        this.emit({ lastSyncedAt: new Date(this.nowMs()).toISOString() });
      }
    } finally {
      await this.refreshCounts();
      this.emit({ isSyncing: false });
      if (!authStopped && this.syncGeneration === expectedGen) {
        await this.scheduleNextPendingRetryIfOnline();
      }
    }

    return {
      skipped: false,
      processed,
      succeeded,
      retried,
      failed,
      authStopped,
    };
  }

  private async syncMarkAllNotificationsReadBatches(
    item: SyncQueueItemRecord,
    expectedGen: number
  ): Promise<"succeeded" | "retried" | "failed" | "auth_stopped"> {
    for (let batch = 0; batch < MAX_MARK_ALL_READ_BATCHES; batch += 1) {
      if (batch > 0) {
        if (
          this.syncGeneration !== expectedGen ||
          !this.session.hasTokens() ||
          this.session.isWipePending()
        ) {
          await this.revertSyncingSafely(item.queueId);
          return "auth_stopped";
        }
        if (!this.snapshot.isOnline) {
          throw new ApiClientError({
            status: 0,
            code: "NETWORK_ERROR",
            message:
              "Network connection lost between mark-all-notifications read batches.",
            isNetworkError: true,
          });
        }
        const revalidated = await this.revalidateOwnerSession(
          item.ownerUserId,
          expectedGen
        );
        if (revalidated === "auth_stopped") {
          await this.revertSyncingSafely(item.queueId);
          return "auth_stopped";
        }
        if (revalidated === "transient") {
          throw new ApiClientError({
            status: 0,
            code: "NETWORK_ERROR",
            message:
              "Temporary network error revalidating session between batches.",
            isNetworkError: true,
          });
        }
      }

      const res = await this.portalApi.markAllNotificationsRead();

      if (!res.hasMore) {
        await this.repos.syncQueue.completeNotificationQueueSync({
          queueId: item.queueId,
        });
        return "succeeded";
      }

      // Guard against infinite loops if backend indicates hasMore without forward progress
      if (!Number.isFinite(res.updatedCount) || res.updatedCount <= 0) {
        const message =
          "Mark-all notifications read returned hasMore=true with zero updated items.";
        await this.repos.syncQueue.markQueueItemFailed({
          queueId: item.queueId,
          retryCount: item.retryCount + 1,
          errorCode: "INTERNAL_ERROR",
          errorMessage: message,
        });
        this.emit({ lastError: message });
        return "failed";
      }
    }

    throw new ApiClientError({
      status: 503,
      code: "INTERNAL_ERROR",
      message:
        "Mark-all notifications read exceeded per-sync batch cap while hasMore remained true.",
      isNetworkError: true,
    });
  }

  private async dispatchClaimedItem(
    item: SyncQueueItemRecord,
    expectedGen: number
  ): Promise<"succeeded" | "retried" | "failed" | "auth_stopped"> {
    try {
      if (item.mutationType === "CREATE_APPOINTMENT") {
        const payload = item.payload as CreateAppointmentQueuePayload;
        const res = await this.portalApi.bookAppointment(
          {
            doctorId: payload.doctorId,
            date: payload.date,
            startTime: payload.startTime,
            reason: payload.reason,
          },
          item.idempotencyKey
        );
        await this.repos.syncQueue.completeCreateAppointmentSync({
          queueId: item.queueId,
          clientTempId: payload.clientTempId,
          appointment: res.appointment,
        });
        return "succeeded";
      }

      if (item.mutationType === "MARK_NOTIFICATION_READ") {
        const payload = item.payload as NotificationToggleQueuePayload;
        await this.portalApi.markNotificationRead(
          payload.notificationId,
          item.idempotencyKey
        );
        await this.repos.syncQueue.completeNotificationQueueSync({
          queueId: item.queueId,
          notificationId: payload.notificationId,
        });
        return "succeeded";
      }

      if (item.mutationType === "MARK_NOTIFICATION_UNREAD") {
        const payload = item.payload as NotificationToggleQueuePayload;
        await this.portalApi.markNotificationUnread(
          payload.notificationId,
          item.idempotencyKey
        );
        await this.repos.syncQueue.completeNotificationQueueSync({
          queueId: item.queueId,
          notificationId: payload.notificationId,
        });
        return "succeeded";
      }

      if (item.mutationType === "MARK_ALL_NOTIFICATIONS_READ") {
        return await this.syncMarkAllNotificationsReadBatches(item, expectedGen);
      }

      await this.repos.syncQueue.markQueueItemFailed({
        queueId: item.queueId,
        retryCount: item.retryCount,
        errorCode: "FORBIDDEN",
        errorMessage: "Unsupported mutation type.",
      });
      return "failed";
    } catch (err) {
      if (
        err instanceof CacheAuthorizationError ||
        (err instanceof ApiClientError && err.status === 401)
      ) {
        await this.revertSyncingSafely(item.queueId);
        this.emit({
          authPaused: true,
          lastError:
            err instanceof Error
              ? err.message
              : "Authentication expired during sync.",
        });
        return "auth_stopped";
      }

      if (isTransientSyncError(err)) {
        const nextRetryCount = item.retryCount + 1;
        const apiErr = err instanceof ApiClientError ? err : null;
        const errorCode = apiErr?.code ?? "NETWORK_ERROR";
        const errorMessage =
          apiErr?.message ?? "Temporary network error during sync.";

        if (nextRetryCount >= MAX_SYNC_RETRY_ATTEMPTS) {
          await this.repos.syncQueue.markQueueItemFailed({
            queueId: item.queueId,
            retryCount: nextRetryCount,
            errorCode,
            errorMessage,
          });
          this.emit({ lastError: errorMessage });
          return "failed";
        }

        const retryAfterSec =
          typeof apiErr?.details?.retryAfterSeconds === "number"
            ? apiErr.details.retryAfterSeconds
            : undefined;
        const delayMs = computeBoundedBackoffMs(
          nextRetryCount,
          retryAfterSec,
          this.randomFloat
        );
        const nextRetryAt = new Date(this.nowMs() + delayMs).toISOString();

        await this.repos.syncQueue.scheduleQueueItemRetry({
          queueId: item.queueId,
          retryCount: nextRetryCount,
          nextRetryAt,
          errorCode,
          errorMessage,
        });
        this.emit({ lastError: errorMessage });
        return "retried";
      }

      const apiErr = err instanceof ApiClientError ? err : null;
      const errorCode = apiErr?.code ?? "INTERNAL_ERROR";
      const errorMessage =
        err instanceof Error ? err.message : "Sync mutation rejected by server.";

      await this.repos.syncQueue.markQueueItemFailed({
        queueId: item.queueId,
        retryCount: item.retryCount + 1,
        errorCode,
        errorMessage,
      });
      this.emit({ lastError: errorMessage });
      return "failed";
    }
  }

  private async scheduleNextPendingRetryIfOnline(): Promise<void> {
    if (
      !this.isStarted ||
      !this.snapshot.isOnline ||
      this.snapshot.authPaused ||
      !this.session.hasTokens() ||
      this.session.isWipePending()
    ) {
      return;
    }

    try {
      const pending = await this.repos.syncQueue.listQueueItems({
        status: "pending",
        limit: 20,
      });
      const scheduled = pending
        .filter((p) => Boolean(p.nextRetryAt))
        .sort((a, b) =>
          (a.nextRetryAt ?? "").localeCompare(b.nextRetryAt ?? "")
        );
      if (scheduled.length === 0) return;

      const earliestMs = Date.parse(scheduled[0].nextRetryAt!);
      if (!Number.isFinite(earliestMs)) return;

      const delayMs = Math.max(50, earliestMs - this.nowMs());
      this.clearRetryTimer();
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        void this.flushNow();
      }, delayMs);
    } catch {
      // Ignore if DB locked/closed during shutdown
    }
  }

  async refreshServerCachesAfterSync(opts: {
    appointments?: boolean;
    notifications?: boolean;
  }): Promise<void> {
    try {
      if (opts.appointments) {
        const res = await this.portalApi.listAppointments({ limit: 50 });
        await this.repos.appointments.upsertAppointments(res.items);
        await this.repos.syncMetadata.upsertMetadata({
          entityKey: "appointments",
          lastSyncedAt: new Date(this.nowMs()).toISOString(),
        });
      }

      if (opts.notifications) {
        const meta = await this.repos.syncMetadata.getMetadata("notifications");
        let cursor: string | undefined;
        let pages = 0;
        const collected: SanitizedNotificationView[] = [];
        let lastUnreadCount: number | undefined;

        do {
          const page = await this.portalApi.listNotifications({
            ...(meta?.lastSince ? { since: meta.lastSince } : {}),
            limit: 50,
            ...(cursor ? { cursor } : {}),
          });
          collected.push(...page.items);
          lastUnreadCount = page.unreadCount;
          cursor = page.nextCursor;
          pages += 1;
        } while (cursor && pages < MAX_DELTA_PAGES);

        if (collected.length > 0) {
          await this.repos.notifications.upsertNotifications(collected, {
            preservePendingSync: true,
          });
        }

        const counts = await this.repos.syncQueue.getQueueCounts();
        const maxCreatedAt = collected.reduce(
          (acc, cur) => (cur.createdAt > acc ? cur.createdAt : acc),
          meta?.lastSince ?? ""
        );
        await this.repos.syncMetadata.upsertMetadata({
          entityKey: "notifications",
          lastSince: maxCreatedAt || meta?.lastSince || null,
          lastSyncedAt: new Date(this.nowMs()).toISOString(),
          unreadCount:
            counts.pending + counts.failed === 0 &&
            typeof lastUnreadCount === "number"
              ? lastUnreadCount
              : await this.repos.notifications.getUnreadCount(),
        });
      }
    } catch {
      // Cache refresh failures do not undo completed mutation sync
    }
  }
}
