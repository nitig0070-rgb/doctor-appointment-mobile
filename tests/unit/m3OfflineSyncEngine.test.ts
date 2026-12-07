/// <reference types="jest" />

import { DatabaseSync, type SQLInputValue } from "node:sqlite";

jest.mock("expo-sqlite", () => ({
  openDatabaseAsync: jest.fn(),
  deleteDatabaseAsync: jest.fn(async () => undefined),
}));

jest.mock("expo-secure-store", () => ({
  getItemAsync: jest.fn(async () => null),
  setItemAsync: jest.fn(async () => undefined),
  deleteItemAsync: jest.fn(async () => undefined),
}));

jest.mock("expo-crypto", () => ({
  getRandomBytesAsync: jest.fn(async (length: number) =>
    new Uint8Array(length).fill(0xef)
  ),
}));

jest.mock("@react-native-community/netinfo", () => ({
  fetch: jest.fn(async () => ({ isConnected: true, isInternetReachable: true })),
  addEventListener: jest.fn(() => () => undefined),
}));

jest.mock("react-native", () => ({
  AppState: {
    addEventListener: jest.fn(() => ({ remove: jest.fn() })),
  },
}));

import {
  CacheAuthorizationError,
  createMobileOfflineRepositories,
  EncryptedDatabaseClient,
  type SqlBindValue,
  type SqlDatabaseExecutor,
  type SqliteDriver,
  type SqlRunResult,
} from "@/database";
import { ApiClientError } from "@/services/api/apiClient";
import type { MobilePortalApi } from "@/services/api/portalApi";
import {
  SecureSessionManager,
  type SecureStoreAdapter,
} from "@/services/auth/secureSession";
import {
  MAX_MARK_ALL_READ_BATCHES,
  MAX_SYNC_RETRY_ATTEMPTS,
  OfflineSyncEngine,
  type AppStateMonitorAdapter,
  type NetworkMonitorAdapter,
} from "@/services/sync/syncEngine";
import type {
  AppointmentView,
  AuthoritativeUserProfile,
  DoctorProfileView,
  DoctorSlotView,
  SanitizedNotificationView,
} from "@/types/api";

function createMemorySecureStore(): SecureStoreAdapter & {
  data: Map<string, string>;
} {
  const data = new Map<string, string>();
  return {
    data,
    async getItemAsync(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    async setItemAsync(key: string, value: string) {
      data.set(key, value);
    },
    async deleteItemAsync(key: string) {
      data.delete(key);
    },
  };
}

function createInMemorySqlCipherDriver(): SqliteDriver {
  let rawDb: DatabaseSync | null = null;

  function toNodeParams(params?: SqlBindValue[]): SQLInputValue[] {
    if (!params) return [];
    return params.map((v) => (typeof v === "boolean" ? (v ? 1 : 0) : v));
  }

  return {
    async openDatabaseAsync(): Promise<SqlDatabaseExecutor> {
      if (!rawDb) {
        rawDb = new DatabaseSync(":memory:");
      }
      const dbRef = rawDb;
      let closed = false;
      let keyApplied = false;

      return {
        async execAsync(source: string) {
          if (closed) throw new Error("Access to closed resource");
          if (/^PRAGMA\s+key/i.test(source.trim())) {
            keyApplied = true;
            return;
          }
          if (/^PRAGMA\s+journal_mode/i.test(source.trim())) {
            dbRef.exec("PRAGMA journal_mode = MEMORY;");
            return;
          }
          dbRef.exec(source);
        },
        async runAsync(source: string, params?: SqlBindValue[]): Promise<SqlRunResult> {
          if (closed) throw new Error("Access to closed resource");
          const res = dbRef.prepare(source).run(...toNodeParams(params));
          return {
            changes: Number(res.changes),
            lastInsertRowId: Number(res.lastInsertRowid),
          };
        },
        async getFirstAsync<T>(
          source: string,
          params?: SqlBindValue[]
        ): Promise<T | null> {
          if (closed) throw new Error("Access to closed resource");
          if (/^\s*PRAGMA\s+cipher_version/i.test(source)) {
            return keyApplied
              ? ({ cipher_version: "4.6.1 community" } as unknown as T)
              : null;
          }
          const row = dbRef.prepare(source).get(...toNodeParams(params));
          return row === undefined ? null : (row as T);
        },
        async getAllAsync<T>(
          source: string,
          params?: SqlBindValue[]
        ): Promise<T[]> {
          if (closed) throw new Error("Access to closed resource");
          return dbRef.prepare(source).all(...toNodeParams(params)) as T[];
        },
        async closeAsync() {
          closed = true;
        },
      };
    },
    async deleteDatabaseAsync() {
      if (rawDb) {
        rawDb.close();
        rawDb = null;
      }
    },
  };
}

function createFakeNetMonitor(initialOnline = true) {
  let online = initialOnline;
  const listeners = new Set<
    (state: { isConnected: boolean | null; isInternetReachable?: boolean | null }) => void
  >();

  const adapter: NetworkMonitorAdapter = {
    async fetch() {
      return { isConnected: online, isInternetReachable: online };
    },
    addEventListener(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    adapter,
    emitOnline(next: boolean) {
      online = next;
      for (const listener of listeners) {
        listener({ isConnected: next, isInternetReachable: next });
      }
    },
  };
}

function createFakeAppStateMonitor(): AppStateMonitorAdapter {
  return {
    addEventListener() {
      return () => undefined;
    },
  };
}

const PATIENT_A: AuthoritativeUserProfile = {
  userId: "pat-a",
  email: "patient.a@example.com",
  name: "Patient A",
  role: "PATIENT",
  emailVerified: true,
  approvalStatus: "ACTIVE",
};

const DOCTOR_1: DoctorProfileView = {
  doctorId: "doc-1",
  userId: "doc-user-1",
  name: "Dr. Mehta",
  email: "dr.mehta@example.com",
  specialty: "Cardiology",
  qualifications: "MD, DM",
  experienceYears: 12,
  consultationFeeInr: 800,
  approvalStatus: "APPROVED",
  version: 1,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

const SLOT_1: DoctorSlotView = {
  slotId: "slot-1",
  doctorId: "doc-1",
  date: "2026-12-15",
  startTime: "10:00",
  endTime: "10:30",
  startMinutes: 600,
  endMinutes: 630,
  durationMinutes: 30,
  timezone: "Asia/Kolkata",
  status: "AVAILABLE",
  version: 1,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

async function setupM3TestHarness(options?: {
  profile?: AuthoritativeUserProfile;
  initialOnline?: boolean;
  portalOverrides?: Partial<MobilePortalApi>;
  getMeImpl?: () => Promise<AuthoritativeUserProfile>;
}) {
  const profile = options?.profile ?? PATIENT_A;
  const store = createMemorySecureStore();
  let currentNowMs = Date.parse("2026-12-07T10:00:00.000Z");

  const session = new SecureSessionManager({
    store,
    nowMs: () => currentNowMs,
  });

  await session.setLoginTokens({
    accessToken: "acc-1",
    idToken: "id-1",
    refreshToken: "ref-1",
    expiresIn: 3600,
    user: {
      userId: profile.userId,
      email: profile.email,
      name: profile.name,
      role: profile.role,
      ...(profile.doctorId ? { doctorId: profile.doctorId } : {}),
    },
  });
  session.setAuthoritativeProfile(profile);

  const driver = createInMemorySqlCipherDriver();
  const dbClient = new EncryptedDatabaseClient({
    sessionManager: session,
    driver,
  });
  const repos = createMobileOfflineRepositories({
    dbClient,
    sessionManager: session,
    nowIso: () => new Date(currentNowMs).toISOString(),
  });

  const portalApi = {
    bookAppointment: jest.fn(async (input, _idem) => ({
      appointment: {
        appointmentId: "appt-server-1",
        patientId: profile.userId,
        patientName: profile.name,
        doctorId: input.doctorId,
        doctorName: DOCTOR_1.name,
        specialty: DOCTOR_1.specialty,
        date: input.date,
        startTime: input.startTime,
        endTime: "10:30",
        reason: input.reason,
        status: "PENDING",
        paymentStatus: "UNPAID",
        consultationFeeInr: 800,
        version: 1,
        createdAt: "2026-12-07T10:01:00.000Z",
        updatedAt: "2026-12-07T10:01:00.000Z",
      } satisfies AppointmentView,
      replayed: false,
    })),
    listAppointments: jest.fn(async () => ({
      items: [],
      hasMore: false,
      pageBudgetExhausted: false,
    })),
    markNotificationRead: jest.fn(async (notificationId) => ({
      notification: {
        notificationId,
        category: "APPOINTMENT",
        eventType: "APPOINTMENT_CONFIRMED",
        title: "Confirmed",
        message: "Confirmed",
        entityType: "APPOINTMENT",
        entityId: "appt-1",
        isRead: true,
        readAt: "2026-12-07T10:01:00.000Z",
        createdAt: "2026-12-07T09:00:00.000Z",
        updatedAt: "2026-12-07T10:01:00.000Z",
      } satisfies SanitizedNotificationView,
      unreadCount: 0,
      alreadyInState: false,
      replayed: false,
    })),
    markNotificationUnread: jest.fn(async (notificationId) => ({
      notification: {
        notificationId,
        category: "APPOINTMENT",
        eventType: "APPOINTMENT_CONFIRMED",
        title: "Confirmed",
        message: "Confirmed",
        entityType: "APPOINTMENT",
        entityId: "appt-1",
        isRead: false,
        createdAt: "2026-12-07T09:00:00.000Z",
        updatedAt: "2026-12-07T10:01:00.000Z",
      } satisfies SanitizedNotificationView,
      unreadCount: 1,
      alreadyInState: false,
      replayed: false,
    })),
    markAllNotificationsRead: jest.fn(async () => ({
      updatedCount: 2,
      unreadCount: 0,
      hasMore: false,
    })),
    listNotifications: jest.fn(async () => ({
      items: [],
      unreadCount: 0,
      hasMore: false,
      pageBudgetExhausted: false,
      serverTime: "2026-12-07T10:01:00.000Z",
    })),
    ...options?.portalOverrides,
  } as unknown as MobilePortalApi;

  const authApi = {
    getMe: jest.fn(
      options?.getMeImpl ?? (async () => session.getAuthoritativeProfile() ?? profile)
    ),
  };

  const net = createFakeNetMonitor(options?.initialOnline ?? true);
  const engine = new OfflineSyncEngine({
    repos,
    portalApi,
    authApi,
    sessionManager: session,
    networkMonitor: net.adapter,
    appStateMonitor: createFakeAppStateMonitor(),
    nowMs: () => currentNowMs,
    randomFloat: () => 0.5,
  });

  return {
    store,
    session,
    dbClient,
    repos,
    portalApi,
    authApi,
    net,
    engine,
    advanceMs(ms: number) {
      currentNowMs += ms;
    },
  };
}

describe("Stage M3 — Offline Sync Queue & Appointment Draft Rules", () => {
  it("creates PENDING_LOCAL offline appointment draft (never CONFIRMED) and preserves it across server cache refreshes", async () => {
    const { repos } = await setupM3TestHarness();

    const { draft, queueItem } =
      await repos.syncQueue.createOfflineAppointmentDraft({
        doctor: DOCTOR_1,
        slot: SLOT_1,
        reason: "Chest discomfort evaluation",
      });

    expect(draft.appointmentId).toMatch(/^local_/);
    expect(draft.status).toBe("PENDING_LOCAL");
    expect(draft.syncStatus).toBe("pending_sync");
    expect(queueItem.mutationType).toBe("CREATE_APPOINTMENT");
    expect(queueItem.status).toBe("pending");
    expect(queueItem.idempotencyKey).toMatch(/^mob-appt-/);

    // Server refresh must not overwrite PENDING_LOCAL draft
    await repos.appointments.upsertAppointments([
      {
        appointmentId: "appt-existing",
        patientId: PATIENT_A.userId,
        patientName: PATIENT_A.name,
        doctorId: DOCTOR_1.doctorId,
        doctorName: DOCTOR_1.name,
        specialty: DOCTOR_1.specialty,
        date: "2026-12-20",
        startTime: "11:00",
        endTime: "11:30",
        status: "CONFIRMED",
        paymentStatus: "PAID",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    ]);

    const all = await repos.appointments.listCachedAppointments();
    expect(all).toHaveLength(2);
    expect(
      all.find((a) => a.appointmentId === draft.appointmentId)?.status
    ).toBe("PENDING_LOCAL");
  });

  it("blocks forbidden online-only mutations (payments, reports, doctor status, prescriptions, admin) from offline queue", async () => {
    const { repos } = await setupM3TestHarness();

    for (const forbidden of [
      "CREATE_PAYMENT_ORDER",
      "VERIFY_PAYMENT",
      "UPLOAD_REPORT",
      "DOWNLOAD_REPORT",
      "CONFIRM_APPOINTMENT",
      "REJECT_APPOINTMENT",
      "CREATE_PRESCRIPTION",
      "AMEND_PRESCRIPTION",
      "ADMIN_APPROVE_DOCTOR",
    ]) {
      expect(() =>
        repos.syncQueue.assertMutationQueueAllowed(forbidden)
      ).toThrow(CacheAuthorizationError);
    }

    // Doctor account cannot queue CREATE_APPOINTMENT
    const docHarness = await setupM3TestHarness({
      profile: {
        userId: "doc-u1",
        email: "doc@example.com",
        name: "Dr. One",
        role: "DOCTOR",
        emailVerified: true,
        approvalStatus: "APPROVED",
        doctorId: "doc-1",
      },
    });
    await expect(
      docHarness.repos.syncQueue.createOfflineAppointmentDraft({
        doctor: DOCTOR_1,
        slot: SLOT_1,
        reason: "Not allowed for doctor",
      })
    ).rejects.toThrow(CacheAuthorizationError);
  });
});

describe("Stage M3 — Synchronization Engine, Idempotency, Conflicts & Security", () => {
  it("synchronizes offline appointment draft on reconnect, prevents concurrent workers, and promotes draft to server status", async () => {
    const { repos, portalApi, authApi, net, engine } = await setupM3TestHarness({
      initialOnline: false,
    });

    await engine.start();

    const { draft, queueItem } =
      await repos.syncQueue.createOfflineAppointmentDraft({
        doctor: DOCTOR_1,
        slot: SLOT_1,
        reason: "Offline booking request",
      });

    // While offline, flushNow skips safely
    const offlineReport = await engine.flushNow();
    expect(offlineReport).toMatchObject({ skipped: true, reason: "offline" });
    expect(portalApi.bookAppointment).not.toHaveBeenCalled();

    // Return online and trigger overlapping flushes -> single-flight prevents duplicate calls
    net.emitOnline(true);
    const [r1, r2] = await Promise.all([engine.flushNow(), engine.flushNow()]);
    expect(r1).toBe(r2);
    expect(portalApi.bookAppointment).toHaveBeenCalledTimes(1);
    expect(portalApi.bookAppointment).toHaveBeenCalledWith(
      {
        doctorId: DOCTOR_1.doctorId,
        date: SLOT_1.date,
        startTime: SLOT_1.startTime,
        reason: "Offline booking request",
      },
      queueItem.idempotencyKey
    );
    expect(authApi.getMe).toHaveBeenCalledTimes(1);

    // Draft promoted to authoritative server status (`PENDING`) and queue cleared
    await expect(repos.syncQueue.listQueueItems()).resolves.toEqual([]);
    const appts = await repos.appointments.listCachedAppointments();
    expect(appts).toHaveLength(1);
    expect(appts[0].appointmentId).toBe("appt-server-1");
    expect(appts[0].status).toBe("PENDING");
    expect(appts[0].syncStatus).toBe("synced");
    expect(
      appts.find((a) => a.appointmentId === draft.appointmentId)
    ).toBeUndefined();

    await engine.stop();
  });

  it("handles 409 slot conflicts without deleting draft and supports slot resolution or discard", async () => {
    const conflictErr = new ApiClientError({
      status: 409,
      code: "CONFLICT",
      message: "Selected slot was booked by another patient.",
    });

    const bookMock = jest
      .fn()
      .mockRejectedValueOnce(conflictErr)
      .mockResolvedValueOnce({
        appointment: {
          appointmentId: "appt-resolved-1",
          patientId: PATIENT_A.userId,
          patientName: PATIENT_A.name,
          doctorId: DOCTOR_1.doctorId,
          doctorName: DOCTOR_1.name,
          specialty: DOCTOR_1.specialty,
          date: "2026-12-16",
          startTime: "11:00",
          endTime: "11:30",
          reason: "Rescheduled slot",
          status: "PENDING",
          paymentStatus: "UNPAID",
          createdAt: "2026-12-07T10:02:00.000Z",
          updatedAt: "2026-12-07T10:02:00.000Z",
        },
        replayed: false,
      });

    const { repos, engine } = await setupM3TestHarness({
      portalOverrides: { bookAppointment: bookMock },
    });

    const { draft, queueItem } =
      await repos.syncQueue.createOfflineAppointmentDraft({
        doctor: DOCTOR_1,
        slot: SLOT_1,
        reason: "Initial slot",
      });

    const report = await engine.flushNow();
    expect(report).toMatchObject({ failed: 1, succeeded: 0 });

    // Local draft is preserved with failed syncStatus and error message
    const preserved = await repos.appointments.getAppointmentById(
      draft.appointmentId
    );
    expect(preserved).toMatchObject({
      appointmentId: draft.appointmentId,
      status: "PENDING_LOCAL",
      syncStatus: "failed",
      localErrorCode: "CONFLICT",
      localErrorMessage: "Selected slot was booked by another patient.",
    });

    // Resolve with new slot -> generates fresh Idempotency-Key and succeeds on next flush
    await repos.syncQueue.resolveConflictedAppointmentSlot({
      clientTempId: draft.appointmentId,
      newSlot: { date: "2026-12-16", startTime: "11:00", endTime: "11:30" },
      reason: "Rescheduled slot",
    });

    const pendingItems = await repos.syncQueue.listQueueItems({
      status: "pending",
    });
    expect(pendingItems).toHaveLength(1);
    expect(pendingItems[0].idempotencyKey).not.toBe(queueItem.idempotencyKey);

    const resolvedReport = await engine.flushNow();
    expect(resolvedReport).toMatchObject({ succeeded: 1, failed: 0 });
    await expect(
      repos.appointments.getAppointmentById("appt-resolved-1")
    ).resolves.toMatchObject({ status: "PENDING", syncStatus: "synced" });

    // Also test discardFailedAppointmentDraft
    const { draft: discardable } =
      await repos.syncQueue.createOfflineAppointmentDraft({
        doctor: DOCTOR_1,
        slot: SLOT_1,
        reason: "Discard test",
      });
    await repos.syncQueue.discardFailedAppointmentDraft(discardable.appointmentId);
    await expect(
      repos.appointments.getAppointmentById(discardable.appointmentId)
    ).resolves.toBeNull();
    await expect(repos.syncQueue.listQueueItems()).resolves.toEqual([]);
  });

  it("enforces bounded exponential backoff with jitter and stops after retry exhaustion while preserving draft", async () => {
    const netErr = new ApiClientError({
      status: 0,
      code: "NETWORK_ERROR",
      message: "Network offline",
      isNetworkError: true,
    });

    const bookMock = jest.fn().mockRejectedValue(netErr);
    const { repos, engine, advanceMs } = await setupM3TestHarness({
      portalOverrides: { bookAppointment: bookMock },
    });

    const { draft } = await repos.syncQueue.createOfflineAppointmentDraft({
      doctor: DOCTOR_1,
      slot: SLOT_1,
      reason: "Retry test",
    });

    // Attempt 1 -> schedules retryCount=1 (~5.5s with 0.5 randomFloat)
    await engine.flushNow();
    let items = await repos.syncQueue.listQueueItems();
    expect(items[0]).toMatchObject({ status: "pending", retryCount: 1 });
    const retry1At = Date.parse(items[0].nextRetryAt!);
    expect(retry1At).toBeGreaterThan(Date.parse("2026-12-07T10:00:00.000Z"));

    // Too early -> skipped until backoff expires
    await engine.flushNow();
    expect(bookMock).toHaveBeenCalledTimes(1);

    // Advance past retry 1 -> Attempt 2 -> schedules retryCount=2 (~16.5s)
    advanceMs(10_000);
    await engine.flushNow();
    items = await repos.syncQueue.listQueueItems();
    expect(items[0]).toMatchObject({ status: "pending", retryCount: 2 });

    // Advance past retry 2 -> Attempt 3 (exhausts MAX_SYNC_RETRY_ATTEMPTS = 3) -> marked failed
    advanceMs(30_000);
    await engine.flushNow();
    items = await repos.syncQueue.listQueueItems();
    expect(items[0]).toMatchObject({
      status: "failed",
      retryCount: MAX_SYNC_RETRY_ATTEMPTS,
      lastErrorCode: "NETWORK_ERROR",
    });

    // Draft preserved and user manual Retry resets retryCount = 0
    const failedDraft = await repos.appointments.getAppointmentById(
      draft.appointmentId
    );
    expect(failedDraft?.syncStatus).toBe("failed");

    await repos.syncQueue.retryFailedQueueItem(items[0].queueId);
    items = await repos.syncQueue.listQueueItems();
    expect(items[0]).toMatchObject({ status: "pending", retryCount: 0 });
  });

  it("stops sync on 401 auth expiry without losing drafts and blocks stale-user execution after account switch", async () => {
    const authErr = new ApiClientError({
      status: 401,
      code: "UNAUTHORIZED",
      message: "Token expired",
    });

    let simulateSwitchToUserB = false;
    const { repos, engine, portalApi } = await setupM3TestHarness({
      getMeImpl: async () => {
        if (simulateSwitchToUserB) {
          return { ...PATIENT_A, userId: "pat-b" };
        }
        throw authErr;
      },
    });

    const { draft } = await repos.syncQueue.createOfflineAppointmentDraft({
      doctor: DOCTOR_1,
      slot: SLOT_1,
      reason: "Auth expiry draft",
    });

    const authReport = await engine.flushNow();
    expect(authReport.authStopped).toBe(true);
    expect(engine.getSnapshot().authPaused).toBe(true);
    expect(portalApi.bookAppointment).not.toHaveBeenCalled();

    // Draft + pending queue preserved cleanly
    await expect(
      repos.appointments.getAppointmentById(draft.appointmentId)
    ).resolves.toMatchObject({ status: "PENDING_LOCAL", syncStatus: "pending_sync" });
    await expect(
      repos.syncQueue.listQueueItems({ status: "pending" })
    ).resolves.toHaveLength(1);

    // Account switch detected via /me -> stops immediately without sending Patient A's draft
    simulateSwitchToUserB = true;
    const switchReport = await engine.flushNow();
    expect(switchReport.authStopped).toBe(true);
    expect(portalApi.bookAppointment).not.toHaveBeenCalled();
  });

  it("coalesces notification toggles with fresh Idempotency-Key, supports read-all, and runs multi-page delta sync", async () => {
    const notifA: SanitizedNotificationView = {
      notificationId: "notif-1",
      category: "APPOINTMENT",
      eventType: "APPOINTMENT_CONFIRMED",
      title: "Appointment Confirmed",
      message: "Confirmed by doctor.",
      entityType: "APPOINTMENT",
      entityId: "appt-1",
      isRead: false,
      createdAt: "2026-12-07T08:00:00.000Z",
      updatedAt: "2026-12-07T08:00:00.000Z",
    };
    const notifB: SanitizedNotificationView = {
      ...notifA,
      notificationId: "notif-2",
      createdAt: "2026-12-07T08:05:00.000Z",
      updatedAt: "2026-12-07T08:05:00.000Z",
    };

    const listNotificationsMock = jest
      .fn()
      .mockResolvedValueOnce({
        items: [notifA],
        unreadCount: 1,
        nextCursor: "cur-2",
        hasMore: true,
        pageBudgetExhausted: false,
        serverTime: "2026-12-07T10:01:00.000Z",
      })
      .mockResolvedValueOnce({
        items: [notifB],
        unreadCount: 1,
        hasMore: false,
        pageBudgetExhausted: false,
        serverTime: "2026-12-07T10:01:00.000Z",
      });

    const { repos, engine, portalApi } = await setupM3TestHarness({
      portalOverrides: {
        listNotifications: listNotificationsMock,
      },
    });

    await repos.notifications.upsertNotifications([notifA, notifB]);

    // Toggle read then unread offline -> coalesces into single pending item with fresh Idempotency-Key
    const q1 = await repos.syncQueue.queueNotificationReadToggle({
      notificationId: "notif-1",
      isRead: true,
    });
    const q2 = await repos.syncQueue.queueNotificationReadToggle({
      notificationId: "notif-1",
      isRead: false,
    });
    expect(q2.queueId).not.toBe(q1.queueId);
    expect(q2.idempotencyKey).not.toBe(q1.idempotencyKey);
    expect(q2.mutationType).toBe("MARK_NOTIFICATION_UNREAD");

    const items = await repos.syncQueue.listQueueItems();
    expect(items).toHaveLength(1);

    const flushRes = await engine.flushNow();
    expect(flushRes).toMatchObject({ succeeded: 1, failed: 0 });
    expect(portalApi.markNotificationUnread).toHaveBeenCalledWith(
      "notif-1",
      q2.idempotencyKey
    );
    // Multi-page delta sync fetched both pages cleanly
    expect(listNotificationsMock).toHaveBeenCalledTimes(2);

    // Test mark-all-read queuing
    await repos.syncQueue.queueMarkAllNotificationsRead();
    await expect(repos.notifications.getUnreadCount()).resolves.toBe(0);
    const readAllRes = await engine.flushNow();
    expect(readAllRes).toMatchObject({ succeeded: 1, failed: 0 });
    expect(portalApi.markAllNotificationsRead).toHaveBeenCalledTimes(1);
  });

  it("processes MARK_ALL_NOTIFICATIONS_READ across multiple hasMore batches and preserves pending_sync until final batch finishes", async () => {
    const notifA: SanitizedNotificationView = {
      notificationId: "notif-b1",
      category: "SYSTEM",
      eventType: "WELCOME",
      title: "Notice 1",
      message: "Unread 1",
      entityType: "DOCTOR",
      entityId: "doc-1",
      isRead: false,
      createdAt: "2026-12-07T08:00:00.000Z",
      updatedAt: "2026-12-07T08:00:00.000Z",
    };

    const batchStatusesDuringCall: string[] = [];
    let callCount = 0;

    const { repos, engine, portalApi, authApi } = await setupM3TestHarness();
    await repos.notifications.upsertNotifications([notifA]);

    portalApi.markAllNotificationsRead = jest.fn(async () => {
      callCount += 1;
      const cached = await repos.notifications.listCachedNotifications();
      batchStatusesDuringCall.push(cached[0].syncStatus);
      if (callCount < 3) {
        return { updatedCount: 50, unreadCount: 100 - callCount * 50, hasMore: true };
      }
      return { updatedCount: 10, unreadCount: 0, hasMore: false };
    });

    await repos.syncQueue.queueMarkAllNotificationsRead();
    const res = await engine.flushNow();

    expect(res).toMatchObject({ succeeded: 1, failed: 0, retried: 0 });
    expect(portalApi.markAllNotificationsRead).toHaveBeenCalledTimes(3);
    // All batches ran while local notification stayed 'pending_sync'
    expect(batchStatusesDuringCall).toEqual([
      "pending_sync",
      "pending_sync",
      "pending_sync",
    ]);
    // Revalidated /me before item + before batch 2 + before batch 3
    expect(authApi.getMe).toHaveBeenCalledTimes(3);
    const afterCached = await repos.notifications.listCachedNotifications();
    expect(afterCached[0].syncStatus).toBe("synced");
    expect((await repos.syncQueue.listQueueItems()).length).toBe(0);
  });

  it("handles partial batch failure in MARK_ALL_NOTIFICATIONS_READ cleanly across retries and preserves failed items on exhaustion", async () => {
    const notif: SanitizedNotificationView = {
      notificationId: "notif-partial",
      category: "APPOINTMENT",
      eventType: "APPOINTMENT_CONFIRMED",
      title: "Partial Fail",
      message: "Msg",
      entityType: "APPOINTMENT",
      entityId: "appt-1",
      isRead: false,
      createdAt: "2026-12-07T08:00:00.000Z",
      updatedAt: "2026-12-07T08:00:00.000Z",
    };

    const markAllMock = jest
      .fn()
      // Flush 1: Batch 1 ok with hasMore=true, Batch 2 transient 500
      .mockResolvedValueOnce({ updatedCount: 50, unreadCount: 10, hasMore: true })
      .mockRejectedValueOnce(
        new ApiClientError({
          status: 500,
          code: "INTERNAL_ERROR",
          message: "Backend timeout on batch 2",
        })
      )
      // Flush 2: recovers and finishes
      .mockResolvedValueOnce({ updatedCount: 10, unreadCount: 0, hasMore: false });

    const { repos, engine, advanceMs } = await setupM3TestHarness({
      portalOverrides: { markAllNotificationsRead: markAllMock },
    });
    await repos.notifications.upsertNotifications([notif]);
    await repos.syncQueue.queueMarkAllNotificationsRead();

    const firstTry = await engine.flushNow();
    expect(firstTry).toMatchObject({ processed: 1, retried: 1, succeeded: 0, failed: 0 });
    // Local cache MUST stay 'pending_sync' after partial batch failure
    expect((await repos.notifications.listCachedNotifications())[0].syncStatus).toBe(
      "pending_sync"
    );

    advanceMs(60_000);
    const retryTry = await engine.flushNow();
    expect(retryTry).toMatchObject({ processed: 1, succeeded: 1, failed: 0 });
    expect((await repos.notifications.listCachedNotifications())[0].syncStatus).toBe(
      "synced"
    );

    // Partial failure exhausting MAX_SYNC_RETRY_ATTEMPTS preserves failed status on queue & cache
    await repos.notifications.upsertNotifications([notif]);
    markAllMock.mockReset();
    markAllMock
      .mockResolvedValueOnce({ updatedCount: 50, unreadCount: 10, hasMore: true })
      .mockRejectedValue(
        new ApiClientError({
          status: 500,
          code: "INTERNAL_ERROR",
          message: "Persistent failure on batch 2",
        })
      );
    await repos.syncQueue.queueMarkAllNotificationsRead();

    for (let attempt = 1; attempt <= MAX_SYNC_RETRY_ATTEMPTS; attempt += 1) {
      await engine.flushNow();
      advanceMs(180_000);
    }
    const qExhausted = await repos.syncQueue.listQueueItems();
    expect(qExhausted[0].status).toBe("failed");
    expect((await repos.notifications.listCachedNotifications())[0].syncStatus).toBe(
      "failed"
    );

    // Infinite-loop zero-progress protection (hasMore: true, updatedCount: 0)
    await repos.notifications.upsertNotifications([notif]);
    markAllMock.mockResolvedValue({ updatedCount: 0, unreadCount: 5, hasMore: true });
    await repos.syncQueue.queueMarkAllNotificationsRead();
    const zeroProgress = await engine.flushNow();
    expect(zeroProgress).toMatchObject({ failed: 1, succeeded: 0 });
    const qFailed = await repos.syncQueue.listQueueItems();
    expect(qFailed[0].status).toBe("failed");
    expect((await repos.notifications.listCachedNotifications())[0].syncStatus).toBe(
      "failed"
    );
  });

  it("bounds excessive hasMore batches without infinite looping and aborts mid-batch on account switch", async () => {
    const notif: SanitizedNotificationView = {
      notificationId: "notif-switch",
      category: "SYSTEM",
      eventType: "WELCOME",
      title: "Switch Test",
      message: "Msg",
      entityType: "DOCTOR",
      entityId: "doc-1",
      isRead: false,
      createdAt: "2026-12-07T08:00:00.000Z",
      updatedAt: "2026-12-07T08:00:00.000Z",
    };

    const userB: AuthoritativeUserProfile = {
      userId: "doc-user-2",
      email: "doc2@example.com",
      name: "Dr. Two",
      role: "DOCTOR",
      doctorId: "doc-2",
      emailVerified: true,
      approvalStatus: "APPROVED",
    };

    // Case A: Switch account between batch 1 (hasMore=true) and batch 2
    let currentActor: AuthoritativeUserProfile = PATIENT_A;
    const markAllBatchMock = jest.fn(async () => {
      // Simulate rapid account switch occurring right as batch 1 completes
      currentActor = userB;
      return { updatedCount: 50, unreadCount: 50, hasMore: true };
    });

    const { repos, engine } = await setupM3TestHarness({
      portalOverrides: { markAllNotificationsRead: markAllBatchMock },
      getMeImpl: async () => currentActor,
    });
    await repos.notifications.upsertNotifications([notif]);
    await repos.syncQueue.queueMarkAllNotificationsRead();

    const switchFlush = await engine.flushNow();
    expect(switchFlush.authStopped).toBe(true);
    expect(markAllBatchMock).toHaveBeenCalledTimes(1);
    expect(engine.getSnapshot().authPaused).toBe(true);
    expect((await repos.notifications.listCachedNotifications())[0].syncStatus).toBe(
      "pending_sync"
    );

    // Case B: Batch cap protection prevents infinite loop when hasMore stays true forever
    const capMock = jest.fn(async () => ({
      updatedCount: 10,
      unreadCount: 99,
      hasMore: true,
    }));
    const capHarness = await setupM3TestHarness({
      portalOverrides: { markAllNotificationsRead: capMock },
    });
    await capHarness.repos.notifications.upsertNotifications([notif]);
    await capHarness.repos.syncQueue.queueMarkAllNotificationsRead();

    const capFlush = await capHarness.engine.flushNow();
    expect(capFlush).toMatchObject({ retried: 1, succeeded: 0 });
    expect(capMock).toHaveBeenCalledTimes(MAX_MARK_ALL_READ_BATCHES);
    expect(
      (await capHarness.repos.notifications.listCachedNotifications())[0].syncStatus
    ).toBe("pending_sync");
  });
});
