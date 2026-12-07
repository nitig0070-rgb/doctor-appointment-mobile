import { Platform } from "react-native";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import * as SQLite from "expo-sqlite";
import {
  deleteDatabaseIgnoringNotFound,
  SECURE_DATABASE_NAME,
} from "@/database/sqliteDeleteHelper";
import type {
  AuthoritativeUserProfile,
  OtpVerifyResponse,
  RefreshSessionResponse,
} from "@/types/api";

export const SECURE_KEYS = {
  ACCESS_TOKEN: "docappt_access_token_v1",
  ID_TOKEN: "docappt_id_token_v1",
  REFRESH_TOKEN: "docappt_refresh_token_v1",
  EXPIRES_AT_MS: "docappt_expires_at_ms_v1",
  DB_ENCRYPTION_KEY: "docappt_db_key_v1",
  WIPE_PENDING: "docappt_wipe_pending_v1",
} as const;

const REFRESH_SKEW_MS = 60_000;

export type SessionEndReason =
  | "manual"
  | "expired"
  | "unauthorized"
  | "admin_web_only"
  | "wipe_failed";

export interface SecureStoreAdapter {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

export interface TokenBundle {
  accessToken: string;
  idToken: string;
  refreshToken: string;
  expiresAtMs: number;
}

export interface SessionListenerEvent {
  authenticated: boolean;
  profile: AuthoritativeUserProfile | null;
  wipePending: boolean;
  tokensRefreshed?: boolean;
  endReason?: SessionEndReason;
}

export type RefreshTokenHandler = (
  refreshToken: string
) => Promise<RefreshSessionResponse>;

export interface CleanupHooks {
  pauseRealtimeAndSync?: () => Promise<void>;
  wipeEncryptedLocalData?: () => Promise<void>;
}

export interface LogoutCleanupResult {
  ok: boolean;
  wipePending: boolean;
  error?: string;
}

function getDefaultSecureStoreAdapter(): SecureStoreAdapter {
  // Web has no native Keychain/Keystore; keep an in-memory-only map (never localStorage).
  if (Platform.OS === "web") {
    const webMemoryStore = new Map<string, string>();
    return {
      getItemAsync: async (key) => webMemoryStore.get(key) ?? null,
      setItemAsync: async (key, value) => {
        webMemoryStore.set(key, value);
      },
      deleteItemAsync: async (key) => {
        webMemoryStore.delete(key);
      },
    };
  }
  return {
    getItemAsync: (key) => SecureStore.getItemAsync(key),
    setItemAsync: (key, value) => SecureStore.setItemAsync(key, value),
    deleteItemAsync: (key) => SecureStore.deleteItemAsync(key),
  };
}

async function defaultGenerateDbHexKey(): Promise<string> {
  const bytes = await Crypto.getRandomBytesAsync(32);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export class SecureSessionManager {
  private readonly store: SecureStoreAdapter;
  private readonly nowMs: () => number;
  private readonly generateDbKeyHex: () => Promise<string>;

  private refreshHandler: RefreshTokenHandler | null = null;
  private cleanupHooks: CleanupHooks = {};

  private tokens: TokenBundle | null = null;
  private authoritativeProfile: AuthoritativeUserProfile | null = null;
  private wipePending = false;
  private sessionGeneration = 0;
  private inFlightRefresh: Promise<string> | null = null;
  private inFlightLogout: Promise<LogoutCleanupResult> | null = null;
  private readonly listeners = new Set<(event: SessionListenerEvent) => void>();

  constructor(options?: {
    store?: SecureStoreAdapter;
    nowMs?: () => number;
    generateDbKeyHex?: () => Promise<string>;
  }) {
    this.store = options?.store ?? getDefaultSecureStoreAdapter();
    this.nowMs = options?.nowMs ?? (() => Date.now());
    this.generateDbKeyHex = options?.generateDbKeyHex ?? defaultGenerateDbHexKey;
  }

  setRefreshHandler(handler: RefreshTokenHandler): void {
    this.refreshHandler = handler;
  }

  registerCleanupHooks(hooks: CleanupHooks): void {
    this.cleanupHooks = { ...this.cleanupHooks, ...hooks };
  }

  /**
   * Registers a cold-start database wipe fallback only when no full EncryptedDatabaseClient
   * hook has been registered yet, avoiding overriding active connection cleanup.
   */
  registerDefaultDatabaseWipeHook(wipeFn: () => Promise<void>): void {
    if (!this.cleanupHooks.wipeEncryptedLocalData) {
      this.cleanupHooks = {
        ...this.cleanupHooks,
        wipeEncryptedLocalData: wipeFn,
      };
    }
  }

  subscribe(listener: (event: SessionListenerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(endReason?: SessionEndReason, tokensRefreshed = false): void {
    const snapshot: SessionListenerEvent = {
      authenticated: Boolean(this.tokens && this.authoritativeProfile && !this.wipePending),
      profile: this.authoritativeProfile ? { ...this.authoritativeProfile } : null,
      wipePending: this.wipePending,
      ...(tokensRefreshed ? { tokensRefreshed: true } : {}),
      ...(endReason ? { endReason } : {}),
    };
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  hasTokens(): boolean {
    return this.tokens !== null && !this.wipePending;
  }

  isWipePending(): boolean {
    return this.wipePending;
  }

  getAccessToken(): string | null {
    if (this.wipePending) return null;
    return this.tokens?.accessToken ?? null;
  }

  getAuthoritativeProfile(): AuthoritativeUserProfile | null {
    if (this.wipePending) return null;
    return this.authoritativeProfile ? { ...this.authoritativeProfile } : null;
  }

  /**
   * Provisions or retrieves the 256-bit SQLCipher encryption key strictly from SecureStore.
   * Fail-closed: refuses to issue or read DB keys while a previous logout wipe is pending.
   */
  async getOrCreateDbEncryptionKey(): Promise<string> {
    const pendingMarker = await this.store.getItemAsync(SECURE_KEYS.WIPE_PENDING);
    if (this.wipePending || pendingMarker === "true") {
      this.wipePending = true;
      throw new Error(
        "Secure logout cleanup is incomplete; local database access is locked until wipe completes."
      );
    }

    const existing = await this.store.getItemAsync(SECURE_KEYS.DB_ENCRYPTION_KEY);
    if (isNonEmptyString(existing) && /^[0-9a-f]{64}$/i.test(existing.trim())) {
      return existing.trim();
    }

    const generated = await this.generateDbKeyHex();
    if (!/^[0-9a-f]{64}$/i.test(generated)) {
      throw new Error("Generated database encryption key is invalid.");
    }
    await this.store.setItemAsync(SECURE_KEYS.DB_ENCRYPTION_KEY, generated);
    return generated;
  }

  /**
   * Hydrates tokens from expo-secure-store into memory without trusting any local role hint.
   * Role & identity must still be verified via live GET /me before granting portal access.
   */
  async hydrateFromSecureStore(): Promise<{
    hydrated: boolean;
    wipePending: boolean;
  }> {
    const pendingMarker = await this.store.getItemAsync(SECURE_KEYS.WIPE_PENDING);
    if (pendingMarker === "true") {
      this.wipePending = true;
      const recovery = await this.completePendingWipe();
      if (!recovery.ok) {
        return { hydrated: false, wipePending: true };
      }
      return { hydrated: false, wipePending: false };
    }

    const [accessToken, idToken, refreshToken, expiresRaw] = await Promise.all([
      this.store.getItemAsync(SECURE_KEYS.ACCESS_TOKEN),
      this.store.getItemAsync(SECURE_KEYS.ID_TOKEN),
      this.store.getItemAsync(SECURE_KEYS.REFRESH_TOKEN),
      this.store.getItemAsync(SECURE_KEYS.EXPIRES_AT_MS),
    ]);

    const expiresAtMs = Number(expiresRaw ?? "");
    if (
      !isNonEmptyString(accessToken) ||
      !isNonEmptyString(idToken) ||
      !isNonEmptyString(refreshToken) ||
      !Number.isFinite(expiresAtMs) ||
      expiresAtMs <= 0
    ) {
      this.tokens = null;
      this.authoritativeProfile = null;
      return { hydrated: false, wipePending: false };
    }

    this.tokens = {
      accessToken,
      idToken,
      refreshToken,
      expiresAtMs,
    };
    this.authoritativeProfile = null;
    this.wipePending = false;
    return { hydrated: true, wipePending: false };
  }

  /**
   * Persists tokens from POST /auth/otp/verify into SecureStore only.
   * Never persists passwords, OTP codes, challenge IDs, or user roles.
   */
  async setLoginTokens(payload: OtpVerifyResponse): Promise<void> {
    if (this.wipePending || (await this.store.getItemAsync(SECURE_KEYS.WIPE_PENDING)) === "true") {
      const recovery = await this.completePendingWipe();
      if (!recovery.ok) {
        throw new Error(
          "Cannot sign in until pending secure data cleanup completes."
        );
      }
    }

    const expiresAtMs = this.nowMs() + Math.max(payload.expiresIn, 60) * 1000;
    this.sessionGeneration += 1;
    this.inFlightRefresh = null;

    const bundle: TokenBundle = {
      accessToken: payload.accessToken,
      idToken: payload.idToken,
      refreshToken: payload.refreshToken,
      expiresAtMs,
    };

    await Promise.all([
      this.store.setItemAsync(SECURE_KEYS.ACCESS_TOKEN, bundle.accessToken),
      this.store.setItemAsync(SECURE_KEYS.ID_TOKEN, bundle.idToken),
      this.store.setItemAsync(SECURE_KEYS.REFRESH_TOKEN, bundle.refreshToken),
      this.store.setItemAsync(SECURE_KEYS.EXPIRES_AT_MS, String(bundle.expiresAtMs)),
    ]);

    this.tokens = bundle;
    this.authoritativeProfile = null;
    this.emit();
  }

  /**
   * Sets the authoritative profile from GET /me in memory only.
   */
  setAuthoritativeProfile(profile: AuthoritativeUserProfile): void {
    if (this.wipePending || !this.tokens) {
      return;
    }
    this.authoritativeProfile = { ...profile };
    this.emit();
  }

  isAccessTokenExpiringSoon(): boolean {
    if (!this.tokens) return true;
    return this.nowMs() >= this.tokens.expiresAtMs - REFRESH_SKEW_MS;
  }

  async getValidAccessToken(): Promise<string | null> {
    if (this.wipePending || !this.tokens) {
      return null;
    }
    if (!this.isAccessTokenExpiringSoon()) {
      return this.tokens.accessToken;
    }
    if (!this.refreshHandler) {
      await this.performFailClosedLogout("expired");
      return null;
    }
    try {
      return await this.refreshAccessToken();
    } catch {
      return null;
    }
  }

  async refreshAccessToken(): Promise<string> {
    if (this.wipePending || !this.tokens) {
      throw new Error("No active session available to refresh");
    }
    if (!this.refreshHandler) {
      throw new Error("Token refresh handler is not configured");
    }
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }

    const activeTokens = this.tokens;
    const expectedGeneration = this.sessionGeneration;

    const refreshPromise = (async () => {
      try {
        const refreshed = await this.refreshHandler!(activeTokens.refreshToken);

        // Guard against race where logout/wipe occurred while /auth/refresh was in flight
        if (this.sessionGeneration !== expectedGeneration || !this.tokens || this.wipePending) {
          throw new Error("Session ended during token refresh");
        }

        if (
          !isNonEmptyString(refreshed.accessToken) ||
          !isNonEmptyString(refreshed.idToken) ||
          typeof refreshed.expiresIn !== "number"
        ) {
          throw new Error("Invalid refresh response payload");
        }

        const updated: TokenBundle = {
          accessToken: refreshed.accessToken,
          idToken: refreshed.idToken,
          // Backend does not rotate refreshToken; preserve existing SecureStore token.
          refreshToken: activeTokens.refreshToken,
          expiresAtMs: this.nowMs() + Math.max(refreshed.expiresIn, 60) * 1000,
        };

        await Promise.all([
          this.store.setItemAsync(SECURE_KEYS.ACCESS_TOKEN, updated.accessToken),
          this.store.setItemAsync(SECURE_KEYS.ID_TOKEN, updated.idToken),
          this.store.setItemAsync(
            SECURE_KEYS.EXPIRES_AT_MS,
            String(updated.expiresAtMs)
          ),
        ]);

        // Re-check generation after async SecureStore writes
        if (this.sessionGeneration !== expectedGeneration || this.wipePending) {
          await this.deleteCredentialKeysSafely();
          throw new Error("Session ended during token persistence");
        }

        this.tokens = updated;
        this.emit(undefined, true);
        return updated.accessToken;
      } catch (err) {
        if (this.sessionGeneration === expectedGeneration) {
          await this.performFailClosedLogout("expired");
        }
        throw err;
      } finally {
        if (this.sessionGeneration === expectedGeneration) {
          this.inFlightRefresh = null;
        }
      }
    })();

    this.inFlightRefresh = refreshPromise;
    return refreshPromise;
  }

  async refreshAfterUnauthorized(failedAccessToken: string): Promise<string> {
    if (this.wipePending || !this.tokens) {
      throw new Error("Session has already ended");
    }
    if (
      this.tokens.accessToken !== failedAccessToken &&
      !this.isAccessTokenExpiringSoon()
    ) {
      return this.tokens.accessToken;
    }
    return this.refreshAccessToken();
  }

  private async deleteCredentialKeysSafely(): Promise<Error | null> {
    const keysToDelete = [
      SECURE_KEYS.ACCESS_TOKEN,
      SECURE_KEYS.ID_TOKEN,
      SECURE_KEYS.REFRESH_TOKEN,
      SECURE_KEYS.EXPIRES_AT_MS,
      SECURE_KEYS.DB_ENCRYPTION_KEY,
    ];
    let firstErr: Error | null = null;
    for (const key of keysToDelete) {
      try {
        await this.store.deleteItemAsync(key);
      } catch (err) {
        if (!firstErr) {
          firstErr =
            err instanceof Error ? err : new Error(`Failed deleting ${key}`);
        }
      }
    }
    return firstErr;
  }

  /**
   * Sequential fail-closed logout:
   * 1) Invalidate in-memory session & pause realtime/sync hooks.
   * 2) Persist wipePending marker.
   * 3) Wipe encrypted local data when available.
   * 4) Erase all SecureStore tokens + SQLCipher key sequentially.
   * 5) Clear wipePending marker ONLY if every step succeeded cleanly.
   */
  async performFailClosedLogout(
    reason: SessionEndReason = "manual"
  ): Promise<LogoutCleanupResult> {
    if (this.inFlightLogout) {
      return this.inFlightLogout;
    }

    this.sessionGeneration += 1;
    this.inFlightRefresh = null;
    this.tokens = null;
    this.authoritativeProfile = null;
    this.wipePending = true;
    this.emit(reason);

    const run = (async (): Promise<LogoutCleanupResult> => {
      let failure: Error | null = null;

      try {
        await this.store.setItemAsync(SECURE_KEYS.WIPE_PENDING, "true");
      } catch (err) {
        failure =
          err instanceof Error ? err : new Error("Failed setting wipe marker");
      }

      if (this.cleanupHooks.pauseRealtimeAndSync) {
        try {
          await this.cleanupHooks.pauseRealtimeAndSync();
        } catch (err) {
          if (!failure) {
            failure =
              err instanceof Error
                ? err
                : new Error("Failed pausing realtime and sync");
          }
        }
      }

      if (this.cleanupHooks.wipeEncryptedLocalData) {
        try {
          await this.cleanupHooks.wipeEncryptedLocalData();
        } catch (err) {
          if (!failure) {
            failure =
              err instanceof Error
                ? err
                : new Error("Failed wiping encrypted local database");
          }
        }
      }

      // Always erase credentials + DB encryption key even if DB file wipe errored (cryptographic erasure).
      const keyErr = await this.deleteCredentialKeysSafely();
      if (!failure && keyErr) {
        failure = keyErr;
      }

      if (!failure) {
        try {
          await this.store.deleteItemAsync(SECURE_KEYS.WIPE_PENDING);
          this.wipePending = false;
          this.emit(reason);
          return { ok: true, wipePending: false };
        } catch (err) {
          failure =
            err instanceof Error ? err : new Error("Failed clearing wipe flag");
        }
      }

      this.wipePending = true;
      this.emit("wipe_failed");
      return {
        ok: false,
        wipePending: true,
        error: failure.message,
      };
    })();

    this.inFlightLogout = run;
    try {
      return await run;
    } finally {
      this.inFlightLogout = null;
    }
  }

  async completePendingWipe(): Promise<LogoutCleanupResult> {
    return this.performFailClosedLogout("wipe_failed");
  }
}

export function createDefaultColdStartDbWipeHook(
  deleteDatabaseAsync: (name: string) => Promise<void> = (name) =>
    SQLite.deleteDatabaseAsync(name)
): () => Promise<void> {
  return () =>
    deleteDatabaseIgnoringNotFound(deleteDatabaseAsync, SECURE_DATABASE_NAME);
}

let defaultMobileSessionManager: SecureSessionManager | undefined;

export function getDefaultMobileSessionManager(): SecureSessionManager {
  if (!defaultMobileSessionManager) {
    defaultMobileSessionManager = new SecureSessionManager();
    defaultMobileSessionManager.registerDefaultDatabaseWipeHook(
      createDefaultColdStartDbWipeHook()
    );
  }
  return defaultMobileSessionManager;
}
