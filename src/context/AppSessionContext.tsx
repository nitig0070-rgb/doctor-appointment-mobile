import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  createMobileOfflineRepositories,
  getDefaultEncryptedDatabaseClient,
  type EncryptedDatabaseClient,
  type MobileOfflineRepositories,
} from "@/database";
import {
  ApiClientError,
  getDefaultMobileApiClient,
  type MobileApiClient,
} from "@/services/api/apiClient";
import {
  createMobilePortalApi,
  type MobilePortalApi,
} from "@/services/api/portalApi";
import {
  createMobileAuthApi,
  parseAccountRestriction,
  type MobileAuthApi,
} from "@/services/auth/authApi";
import {
  getDefaultMobileSessionManager,
  type SecureSessionManager,
} from "@/services/auth/secureSession";
import {
  MobileRealtimeClient,
  type RealtimeNotificationEvent,
  type RealtimeStateSnapshot,
} from "@/services/realtime/wsClient";
import {
  OfflineSyncEngine,
  type SyncEngineSnapshot,
} from "@/services/sync/syncEngine";
import type {
  AccountRestrictionInfo,
  AuthoritativeUserProfile,
} from "@/types/api";

export type SessionStatus =
  | "booting"
  | "unauthenticated"
  | "admin_web_only"
  | "restricted"
  | "authenticated";

export interface AppSessionContextValue {
  status: SessionStatus;
  profile: AuthoritativeUserProfile | null;
  restriction: AccountRestrictionInfo | null;
  wipePending: boolean;
  syncState: SyncEngineSnapshot;
  realtimeState: RealtimeStateSnapshot;
  unreadCount: number;
  eventRevision: number;
  lastRealtimeEvent: RealtimeNotificationEvent | null;
  authApi: MobileAuthApi;
  portalApi: MobilePortalApi;
  repos: MobileOfflineRepositories;
  syncEngine: OfflineSyncEngine;
  sessionManager: SecureSessionManager;
  dbClient: EncryptedDatabaseClient;
  completeOtpLogin: (input: {
    challengeId: string;
    email: string;
    otp: string;
  }) => Promise<AuthoritativeUserProfile>;
  refreshProfile: () => Promise<AuthoritativeUserProfile | null>;
  refreshUnreadCount: () => Promise<void>;
  triggerManualSync: () => Promise<void>;
  logout: () => Promise<void>;
  retryPendingWipe: () => Promise<void>;
  clearRestriction: () => void;
}

const AppSessionContext = createContext<AppSessionContextValue | null>(null);

export interface AppSessionOverrides {
  sessionManager?: SecureSessionManager;
  apiClient?: MobileApiClient;
  authApi?: MobileAuthApi;
  portalApi?: MobilePortalApi;
  dbClient?: EncryptedDatabaseClient;
  repos?: MobileOfflineRepositories;
  syncEngine?: OfflineSyncEngine;
  realtimeClient?: MobileRealtimeClient;
  skipAutoBoot?: boolean;
}

export function AppSessionProvider({
  children,
  overrides,
}: {
  children: React.ReactNode;
  overrides?: AppSessionOverrides;
}) {
  const [eventRevision, setEventRevision] = useState(0);
  const [lastRealtimeEvent, setLastRealtimeEvent] =
    useState<RealtimeNotificationEvent | null>(null);

  const [services] = useState(() => {
    const sessionManager =
      overrides?.sessionManager ?? getDefaultMobileSessionManager();
    const apiClient = overrides?.apiClient ?? getDefaultMobileApiClient();
    const authApi =
      overrides?.authApi ??
      createMobileAuthApi({ apiClient, sessionManager });
    const portalApi =
      overrides?.portalApi ?? createMobilePortalApi({ apiClient });
    const dbClient =
      overrides?.dbClient ?? getDefaultEncryptedDatabaseClient();
    const repos =
      overrides?.repos ??
      createMobileOfflineRepositories({ dbClient, sessionManager });
    const syncEngine =
      overrides?.syncEngine ??
      new OfflineSyncEngine({
        repos,
        portalApi,
        authApi,
        sessionManager,
      });

    const realtimeClient =
      overrides?.realtimeClient ??
      new MobileRealtimeClient({
        portalApi,
        sessionManager,
        onEvent: (evt) => {
          setLastRealtimeEvent(evt);
          setEventRevision((n) => n + 1);
          void syncEngine.refreshServerCachesAfterSync({
            appointments: true,
            notifications: true,
          });
        },
        onPollFallback: async () => {
          await syncEngine.refreshServerCachesAfterSync({
            appointments: true,
            notifications: true,
          });
          setEventRevision((n) => n + 1);
        },
      });

    return {
      sessionManager,
      authApi,
      portalApi,
      dbClient,
      repos,
      syncEngine,
      realtimeClient,
    };
  });

  const [status, setStatus] = useState<SessionStatus>(
    overrides?.skipAutoBoot ? "unauthenticated" : "booting"
  );
  const [profile, setProfile] = useState<AuthoritativeUserProfile | null>(null);
  const [restriction, setRestriction] =
    useState<AccountRestrictionInfo | null>(null);
  const [wipePending, setWipePending] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [syncState, setSyncState] = useState<SyncEngineSnapshot>(() =>
    services.syncEngine.getSnapshot()
  );
  const [realtimeState, setRealtimeState] = useState<RealtimeStateSnapshot>(() =>
    services.realtimeClient.getState()
  );
  const lastSyncedTokenRef = useRef<string | null>(null);
  const inFlightRefreshProfileRef = useRef<Promise<AuthoritativeUserProfile | null> | null>(
    null
  );

  const refreshUnreadCount = useCallback(async () => {
    const activeProfile = services.sessionManager.getAuthoritativeProfile();
    if (!activeProfile || activeProfile.role === "ADMIN") {
      setUnreadCount(0);
      return;
    }
    try {
      const localCount = await services.repos.notifications.getUnreadCount();
      setUnreadCount(localCount);
    } catch {
      // Ignore if DB not initialized
    }
  }, [services]);

  const activateAuthenticatedRuntime = useCallback(
    async (verifiedProfile: AuthoritativeUserProfile) => {
      if (verifiedProfile.role === "ADMIN") {
        // Strictly block Admin clinical cache & tabs on mobile
        await services.sessionManager.performFailClosedLogout("admin_web_only");
        setProfile(null);
        setRestriction({
          reason: "ADMIN_WEB_ONLY",
          message:
            "Administrator accounts must sign in on the Web Admin Portal.",
        });
        setStatus("admin_web_only");
        return;
      }

      await services.dbClient.initialize();
      await services.repos.profiles.upsertCurrentProfile();
      lastSyncedTokenRef.current = services.sessionManager.getAccessToken();
      setProfile(verifiedProfile);
      setRestriction(null);
      setStatus("authenticated");

      await services.syncEngine.start();
      services.realtimeClient.start();
      await refreshUnreadCount();
    },
    [refreshUnreadCount, services]
  );

  const refreshProfile = useCallback(async () => {
    if (inFlightRefreshProfileRef.current) {
      return inFlightRefreshProfileRef.current;
    }

    const syncPromise = (async () => {
      try {
        const live = await services.authApi.getMe();
        lastSyncedTokenRef.current = services.sessionManager.getAccessToken();
        if (live.role === "ADMIN") {
          await services.sessionManager.performFailClosedLogout("admin_web_only");
          setProfile(null);
          setRestriction({
            reason: "ADMIN_WEB_ONLY",
            message:
              "Administrator accounts must sign in on the Web Admin Portal.",
          });
          setStatus("admin_web_only");
          return null;
        }
        services.sessionManager.setAuthoritativeProfile(live);
        setProfile(live);
        setRestriction(null);
        setStatus("authenticated");
        await services.repos.profiles.upsertCurrentProfile().catch(() => undefined);
        return live;
      } catch (err) {
        lastSyncedTokenRef.current = null;
        const parsed = parseAccountRestriction(err);
        if (parsed?.reason === "ADMIN_WEB_ONLY") {
          await services.sessionManager.performFailClosedLogout("admin_web_only");
          setProfile(null);
          setRestriction(parsed);
          setStatus("admin_web_only");
        } else if (parsed) {
          await services.sessionManager.performFailClosedLogout("unauthorized");
          setProfile(null);
          setRestriction(parsed);
          setStatus("restricted");
        } else if (
          err instanceof ApiClientError &&
          (err.status === 401 || err.status === 403)
        ) {
          await services.sessionManager.performFailClosedLogout("unauthorized");
          setProfile(null);
          setStatus("unauthenticated");
        }
        return null;
      }
    })().finally(() => {
      inFlightRefreshProfileRef.current = null;
    });

    inFlightRefreshProfileRef.current = syncPromise;
    return syncPromise;
  }, [services]);

  useEffect(() => {
    const unsubSync = services.syncEngine.subscribe(setSyncState);
    const unsubRt = services.realtimeClient.subscribe(setRealtimeState);
    const unsubSession = services.sessionManager.subscribe((evt) => {
      setWipePending(evt.wipePending);
      if (evt.tokensRefreshed) {
        const currentTok = services.sessionManager.getAccessToken();
        if (currentTok && lastSyncedTokenRef.current !== currentTok) {
          void refreshProfile();
        }
        return;
      }
      if (!evt.authenticated) {
        lastSyncedTokenRef.current = null;
        if (evt.endReason === "admin_web_only") {
          setStatus("admin_web_only");
        } else if (evt.endReason) {
          setStatus("unauthenticated");
        }
        setProfile(null);
        setUnreadCount(0);
      }
    });

    if (!overrides?.skipAutoBoot) {
      void (async () => {
        try {
          const hydrated = await services.authApi.hydrateSession();
          if (services.sessionManager.isWipePending()) {
            setWipePending(true);
            setStatus("unauthenticated");
            return;
          }
          if (hydrated) {
            await activateAuthenticatedRuntime(hydrated);
          } else {
            setStatus("unauthenticated");
          }
        } catch (err) {
          const parsed = parseAccountRestriction(err);
          if (parsed?.reason === "ADMIN_WEB_ONLY") {
            setRestriction(parsed);
            setStatus("admin_web_only");
          } else if (parsed) {
            setRestriction(parsed);
            setStatus("restricted");
          } else {
            setStatus("unauthenticated");
          }
        }
      })();
    }

    return () => {
      unsubSync();
      unsubRt();
      unsubSession();
      void services.syncEngine.stop();
      services.realtimeClient.stop();
    };
  }, [activateAuthenticatedRuntime, overrides?.skipAutoBoot, refreshProfile, services]);

  const completeOtpLogin = useCallback(
    async (input: { challengeId: string; email: string; otp: string }) => {
      try {
        const res = await services.authApi.verifyLoginOtp(input);
        await activateAuthenticatedRuntime(res.profile);
        return res.profile;
      } catch (err) {
        const parsed = parseAccountRestriction(err);
        if (parsed?.reason === "ADMIN_WEB_ONLY") {
          setRestriction(parsed);
          setStatus("admin_web_only");
        } else if (parsed) {
          setRestriction(parsed);
          setStatus("restricted");
        }
        throw err;
      }
    },
    [activateAuthenticatedRuntime, services]
  );

  const triggerManualSync = useCallback(async () => {
    await services.syncEngine.flushNow();
    await refreshUnreadCount();
    setEventRevision((n) => n + 1);
  }, [refreshUnreadCount, services]);

  const logout = useCallback(async () => {
    await services.authApi.logout();
    setProfile(null);
    setRestriction(null);
    setUnreadCount(0);
    setStatus("unauthenticated");
  }, [services]);

  const retryPendingWipe = useCallback(async () => {
    const res = await services.sessionManager.completePendingWipe();
    setWipePending(res.wipePending);
  }, [services]);

  const clearRestriction = useCallback(() => {
    setRestriction(null);
    setStatus("unauthenticated");
  }, []);

  const value = useMemo<AppSessionContextValue>(
    () => ({
      status,
      profile,
      restriction,
      wipePending,
      syncState,
      realtimeState,
      unreadCount,
      eventRevision,
      lastRealtimeEvent,
      authApi: services.authApi,
      portalApi: services.portalApi,
      repos: services.repos,
      syncEngine: services.syncEngine,
      sessionManager: services.sessionManager,
      dbClient: services.dbClient,
      completeOtpLogin,
      refreshProfile,
      refreshUnreadCount,
      triggerManualSync,
      logout,
      retryPendingWipe,
      clearRestriction,
    }),
    [
      clearRestriction,
      completeOtpLogin,
      eventRevision,
      lastRealtimeEvent,
      logout,
      profile,
      realtimeState,
      refreshProfile,
      refreshUnreadCount,
      restriction,
      retryPendingWipe,
      services,
      status,
      syncState,
      triggerManualSync,
      unreadCount,
      wipePending,
    ]
  );

  return (
    <AppSessionContext.Provider value={value}>
      {children}
    </AppSessionContext.Provider>
  );
}

export function useAppSession(): AppSessionContextValue {
  const ctx = useContext(AppSessionContext);
  if (!ctx) {
    throw new Error("useAppSession must be used within AppSessionProvider.");
  }
  return ctx;
}
