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
    new Uint8Array(length).fill(0xcd)
  ),
}));

import {
  CacheAuthorizationError,
  CURRENT_SCHEMA_VERSION,
  createMobileOfflineRepositories,
  DatabaseSecurityError,
  EncryptedDatabaseClient,
  getAppliedMigrations,
  runDatabaseMigrations,
  SECURE_DATABASE_NAME,
  type SqlBindValue,
  type SqlDatabaseExecutor,
  type SqliteDriver,
  type SqlRunResult,
} from "@/database";
import { createMobileApiClient } from "@/services/api/apiClient";
import { createMobileAuthApi } from "@/services/auth/authApi";
import {
  SECURE_KEYS,
  SecureSessionManager,
  type SecureStoreAdapter,
} from "@/services/auth/secureSession";
import type {
  AppointmentView,
  AuthoritativeUserProfile,
  DoctorProfileView,
  DoctorSlotView,
  PrescriptionView,
  SanitizedNotificationView,
} from "@/types/api";

function createMemorySecureStore(
  initial: Record<string, string> = {}
): SecureStoreAdapter & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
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

/**
 * In-memory SQLite test harness faithful to Expo SDK 58 `expo-sqlite@~58.0.18` semantics:
 * - No `withExclusiveTransactionAsync()` (which natively opens an unkeyed `useNewConnection: true`).
 * - `deleteDatabaseAsync` throws native `DatabaseNotFoundException` if DB file was never created/deleted.
 * - `deleteDatabaseAsync` throws native `DeleteDatabaseException` if any open connection still exists.
 * - `closeAsync()` failure keeps connection open and prevents deletion.
 *
 * NOTE: Still mocks native SQLCipher C library PRAGMAs (`PRAGMA key` / `PRAGMA cipher_version`).
 * Real on-disk AES-256 encryption requires native Android/iOS binary verification.
 */
function createMockSqlCipherDriver(options?: {
  sqlCipherAvailable?: boolean;
  cipherVersion?: string;
  failDeleteError?: Error | null;
  failCloseOnce?: boolean;
  openDelayMs?: number;
  initiallyHasFileOnDisk?: boolean;
}) {
  const sqlCipherAvailable = options?.sqlCipherAvailable ?? true;
  const cipherVersion = options?.cipherVersion ?? "4.6.1 community";
  let failDeleteError: Error | null = options?.failDeleteError ?? null;
  let failCloseOnce = options?.failCloseOnce ?? false;
  const openDelayMs = options?.openDelayMs ?? 0;

  let persistedRawDb: DatabaseSync | null = null;
  let hasFileOnDisk = options?.initiallyHasFileOnDisk ?? false;
  let sealedWithKey: string | null = null;
  let openCalls = 0;
  let closeCalls = 0;
  let deleteCalls = 0;
  let nextConnectionId = 1;
  const openConnections = new Set<number>();
  const connectionIdsUsed = new Set<number>();
  const executedPragmas: string[] = [];

  function toNodeBindParams(params?: SqlBindValue[]): SQLInputValue[] {
    if (!params) return [];
    return params.map((value) => {
      if (typeof value === "boolean") return value ? 1 : 0;
      return value;
    });
  }

  function makeExecutor(
    rawDb: DatabaseSync,
    connectionId: number,
    connectionState: { appliedKey: string | null; closed: boolean }
  ): SqlDatabaseExecutor {
    const assertOpen = () => {
      if (connectionState.closed) {
        throw new Error("Access to closed resource");
      }
    };

    const assertDecryptionIfSealed = () => {
      if (
        sealedWithKey &&
        connectionState.appliedKey !== sealedWithKey
      ) {
        throw new Error("file is not a database");
      }
    };

    const assertKeyApplied = () => {
      if (!connectionState.appliedKey && sqlCipherAvailable && sealedWithKey) {
        throw new Error("file is not a database");
      }
    };

    return {
      async execAsync(source: string): Promise<void> {
        assertOpen();
        connectionIdsUsed.add(connectionId);
        const trimmed = source.trim();
        const pragmaKeyMatch = trimmed.match(
          /^PRAGMA\s+key\s*=\s*"x'([0-9a-f]+)'"\s*;?$/i
        );
        if (pragmaKeyMatch) {
          executedPragmas.push("PRAGMA key = [REDACTED]");
          connectionState.appliedKey = pragmaKeyMatch[1].toLowerCase();
          if (sqlCipherAvailable && !sealedWithKey) {
            sealedWithKey = connectionState.appliedKey;
          }
          return;
        }
        if (/^PRAGMA\s+journal_mode\s*=\s*WAL\s*;?$/i.test(trimmed)) {
          executedPragmas.push("PRAGMA journal_mode = WAL");
          rawDb.exec("PRAGMA journal_mode = MEMORY;");
          return;
        }
        if (/^PRAGMA\s+foreign_keys\s*=\s*ON\s*;?$/i.test(trimmed)) {
          executedPragmas.push("PRAGMA foreign_keys = ON");
        }
        assertKeyApplied();
        assertDecryptionIfSealed();
        rawDb.exec(source);
      },

      async runAsync(
        source: string,
        params?: SqlBindValue[]
      ): Promise<SqlRunResult> {
        assertOpen();
        connectionIdsUsed.add(connectionId);
        assertKeyApplied();
        assertDecryptionIfSealed();
        const stmt = rawDb.prepare(source);
        const res = stmt.run(...toNodeBindParams(params));
        return {
          changes: Number(res.changes),
          lastInsertRowId: Number(res.lastInsertRowid),
        };
      },

      async getFirstAsync<T>(
        source: string,
        params?: SqlBindValue[]
      ): Promise<T | null> {
        assertOpen();
        connectionIdsUsed.add(connectionId);
        if (/^\s*PRAGMA\s+cipher_version\s*;?\s*$/i.test(source)) {
          executedPragmas.push("PRAGMA cipher_version");
          if (!sqlCipherAvailable || !connectionState.appliedKey) {
            return null;
          }
          return { cipher_version: cipherVersion } as unknown as T;
        }
        assertKeyApplied();
        assertDecryptionIfSealed();
        const stmt = rawDb.prepare(source);
        const row = stmt.get(...toNodeBindParams(params));
        return row === undefined ? null : (row as T);
      },

      async getAllAsync<T>(
        source: string,
        params?: SqlBindValue[]
      ): Promise<T[]> {
        assertOpen();
        connectionIdsUsed.add(connectionId);
        assertKeyApplied();
        assertDecryptionIfSealed();
        const stmt = rawDb.prepare(source);
        return stmt.all(...toNodeBindParams(params)) as T[];
      },

      async closeAsync(): Promise<void> {
        if (connectionState.closed) {
          throw new Error("Access to closed resource");
        }
        if (failCloseOnce) {
          failCloseOnce = false;
          throw new Error("ERR_INTERNAL_SQLITE_ERROR: unable to close due to unfinalized statements");
        }
        connectionState.closed = true;
        openConnections.delete(connectionId);
        closeCalls += 1;
      },
    };
  }

  const driver: SqliteDriver = {
    async openDatabaseAsync(_name: string): Promise<SqlDatabaseExecutor> {
      openCalls += 1;
      if (openDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, openDelayMs));
      }
      if (!persistedRawDb) {
        persistedRawDb = new DatabaseSync(":memory:");
        hasFileOnDisk = true;
      }
      const connId = nextConnectionId++;
      openConnections.add(connId);
      return makeExecutor(persistedRawDb, connId, {
        appliedKey: null,
        closed: false,
      });
    },
    async deleteDatabaseAsync(name: string): Promise<void> {
      deleteCalls += 1;
      if (openConnections.size > 0) {
        const err = new Error(
          `Unable to delete database '${name}' that is currently open. Close it prior to deletion.`
        );
        err.name = "DeleteDatabaseException";
        throw err;
      }
      if (failDeleteError) {
        throw failDeleteError;
      }
      if (!hasFileOnDisk) {
        const err = new Error(
          `Call to function 'ExpoSQLite.deleteDatabaseAsync' has been rejected.\n→ Caused by: expo.modules.sqlite.DatabaseNotFoundException: Database '${name}' not found`
        );
        err.name = "CodedError";
        throw err;
      }
      if (persistedRawDb) {
        persistedRawDb.close();
        persistedRawDb = null;
      }
      hasFileOnDisk = false;
      sealedWithKey = null;
    },
  };

  return {
    driver,
    setFailDeleteError(next: Error | null) {
      failDeleteError = next;
    },
    setFailCloseOnce(next: boolean) {
      failCloseOnce = next;
    },
    setHasFileOnDisk(next: boolean) {
      hasFileOnDisk = next;
    },
    getStats() {
      return {
        openCalls,
        closeCalls,
        deleteCalls,
        openConnectionCount: openConnections.size,
        uniqueConnectionsUsedCount: connectionIdsUsed.size,
        hasPersistedDb: persistedRawDb !== null,
        hasFileOnDisk,
        sealedWithKey,
        executedPragmas: [...executedPragmas],
      };
    },
    getRawTableCount(): number {
      if (!persistedRawDb) return 0;
      const row = persistedRawDb
        .prepare(
          "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%';"
        )
        .get() as { cnt: number };
      return row.cnt;
    },
  };
}

async function createAuthenticatedContext(params: {
  profile: AuthoritativeUserProfile;
  harness?: ReturnType<typeof createMockSqlCipherDriver>;
  store?: SecureStoreAdapter & { data: Map<string, string> };
  nowIso?: () => string;
}) {
  const store = params.store ?? createMemorySecureStore();
  const session = new SecureSessionManager({
    store,
    nowMs: () => 1_700_000_000_000,
  });

  await session.setLoginTokens({
    accessToken: `acc-${params.profile.userId}`,
    idToken: `id-${params.profile.userId}`,
    refreshToken: `ref-${params.profile.userId}`,
    expiresIn: 3600,
    user: {
      userId: params.profile.userId,
      email: params.profile.email,
      name: params.profile.name,
      role: params.profile.role,
      ...(params.profile.doctorId ? { doctorId: params.profile.doctorId } : {}),
    },
  });
  session.setAuthoritativeProfile(params.profile);

  const harness = params.harness ?? createMockSqlCipherDriver();
  const dbClient = new EncryptedDatabaseClient({
    sessionManager: session,
    driver: harness.driver,
  });
  const repos = createMobileOfflineRepositories({
    dbClient,
    sessionManager: session,
    nowIso: params.nowIso ?? (() => "2026-12-07T09:00:00.000Z"),
  });

  return { store, session, harness, dbClient, repos };
}

const PATIENT_A: AuthoritativeUserProfile = {
  userId: "pat-a",
  email: "patient.a@example.com",
  name: "Patient A",
  role: "PATIENT",
  emailVerified: true,
  approvalStatus: "ACTIVE",
};

const PATIENT_B: AuthoritativeUserProfile = {
  userId: "pat-b",
  email: "patient.b@example.com",
  name: "Patient B",
  role: "PATIENT",
  emailVerified: true,
  approvalStatus: "ACTIVE",
};

const APPROVED_DOCTOR: AuthoritativeUserProfile = {
  userId: "doc-user-1",
  email: "dr.mehta@example.com",
  name: "Dr. Mehta",
  role: "DOCTOR",
  emailVerified: true,
  approvalStatus: "APPROVED",
  doctorId: "doc-1",
};

const PENDING_DOCTOR: AuthoritativeUserProfile = {
  userId: "doc-user-pending",
  email: "dr.pending@example.com",
  name: "Dr. Pending",
  role: "DOCTOR",
  emailVerified: true,
  approvalStatus: "PENDING_APPROVAL",
  doctorId: "doc-pending",
};

const SAMPLE_DOCTOR: DoctorProfileView = {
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

const SAMPLE_SLOT: DoctorSlotView = {
  slotId: "slot-doc-1-2026-12-10-0900",
  doctorId: "doc-1",
  date: "2026-12-10",
  startTime: "09:00",
  endTime: "09:30",
  startMinutes: 540,
  endMinutes: 570,
  durationMinutes: 30,
  timezone: "Asia/Kolkata",
  status: "AVAILABLE",
  version: 1,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

const APPT_PATIENT_A: AppointmentView = {
  appointmentId: "appt-a-1",
  patientId: "pat-a",
  patientName: "Patient A",
  doctorId: "doc-1",
  doctorName: "Dr. Mehta",
  specialty: "Cardiology",
  date: "2026-12-10",
  startTime: "09:00",
  endTime: "09:30",
  reason: "Routine follow-up",
  status: "CONFIRMED",
  paymentStatus: "PAID",
  consultationFeeInr: 800,
  version: 2,
  createdAt: "2026-12-05T10:00:00.000Z",
  updatedAt: "2026-12-05T10:30:00.000Z",
};

const RX_PATIENT_A: PrescriptionView = {
  prescriptionId: "rx-a-1",
  appointmentId: "appt-a-1",
  patientId: "pat-a",
  doctorId: "doc-1",
  currentVersion: 1,
  status: "ACTIVE",
  prescribedDate: "2026-12-10",
  medicines: [
    {
      name: "Atorvastatin",
      dosage: "10mg",
      frequency: "Once daily",
      duration: "30 days",
      instructions: "After dinner",
    },
  ],
  diagnosisSummary: "Mild hyperlipidemia",
  clinicalNotes: "Repeat lipid panel after 30 days",
  followUpDate: "2027-01-10",
  createdByDoctorId: "doc-1",
  createdAt: "2026-12-10T10:00:00.000Z",
  updatedAt: "2026-12-10T10:00:00.000Z",
};

describe("Stage M2 — SQLCipher Initialization & Connection Reuse", () => {
  it("retrieves 256-bit key from SecureStore, applies PRAGMA key, verifies cipher_version, and runs all transactions on the single keyed connection", async () => {
    const { store, dbClient, repos, harness } = await createAuthenticatedContext({
      profile: PATIENT_A,
    });

    const db = await dbClient.initialize();
    await repos.appointments.upsertAppointments([APPT_PATIENT_A]);
    const stats = harness.getStats();

    expect(dbClient.isInitialized()).toBe(true);
    expect(dbClient.getCipherVersion()).toBe("4.6.1 community");
    expect(dbClient.getSchemaVersion()).toBe(CURRENT_SCHEMA_VERSION);
    expect(store.data.get(SECURE_KEYS.DB_ENCRYPTION_KEY)).toMatch(
      /^[0-9a-f]{64}$/
    );
    expect(stats.executedPragmas.slice(0, 4)).toEqual([
      "PRAGMA key = [REDACTED]",
      "PRAGMA cipher_version",
      "PRAGMA foreign_keys = ON",
      "PRAGMA journal_mode = WAL",
    ]);
    // Critical audit check: never opens a secondary unkeyed transaction connection
    expect(stats.openCalls).toBe(1);
    expect(stats.uniqueConnectionsUsedCount).toBe(1);
    expect("withExclusiveTransactionAsync" in db).toBe(false);

    const applied = await getAppliedMigrations(db);
    expect(applied).toHaveLength(CURRENT_SCHEMA_VERSION);
    expect(applied[applied.length - 1].version).toBe(CURRENT_SCHEMA_VERSION);
  });

  it("enforces session.hasTokens() inside initialize()", async () => {
    const store = createMemorySecureStore();
    const session = new SecureSessionManager({ store });
    const harness = createMockSqlCipherDriver();
    const dbClient = new EncryptedDatabaseClient({
      sessionManager: session,
      driver: harness.driver,
    });

    await expect(dbClient.initialize()).rejects.toMatchObject({
      name: "DatabaseSecurityError",
      code: "UNAUTHORIZED",
    });
    expect(harness.getStats().openCalls).toBe(0);
    expect(store.data.get(SECURE_KEYS.DB_ENCRYPTION_KEY)).toBeUndefined();
  });

  it("deduplicates concurrent initialize() calls via single-flight lock", async () => {
    const harness = createMockSqlCipherDriver({ openDelayMs: 20 });
    const { dbClient } = await createAuthenticatedContext({
      profile: PATIENT_A,
      harness,
    });

    const [db1, db2, db3] = await Promise.all([
      dbClient.initialize(),
      dbClient.initialize(),
      dbClient.initialize(),
    ]);

    expect(db1).toBe(db2);
    expect(db2).toBe(db3);
    expect(harness.getStats().openCalls).toBe(1);
  });

  it("fails closed without creating tables or falling back to plaintext when SQLCipher is unavailable", async () => {
    const harness = createMockSqlCipherDriver({ sqlCipherAvailable: false });
    const { dbClient } = await createAuthenticatedContext({
      profile: PATIENT_A,
      harness,
    });

    await expect(dbClient.initialize()).rejects.toMatchObject({
      name: "DatabaseSecurityError",
      code: "SQLCIPHER_UNAVAILABLE",
    });

    expect(dbClient.isInitialized()).toBe(false);
    expect(dbClient.getCipherVersion()).toBeNull();
    expect(harness.getStats().closeCalls).toBe(1);
    expect(harness.getRawTableCount()).toBe(0);
  });

  it("fails closed when SecureStore key retrieval fails or wrong key fails decryption", async () => {
    const failingStore = createMemorySecureStore();
    failingStore.getItemAsync = async (key: string) => {
      if (key === SECURE_KEYS.DB_ENCRYPTION_KEY) {
        throw new Error("Keystore locked");
      }
      return failingStore.data.get(key) ?? null;
    };

    const harness = createMockSqlCipherDriver();
    const { dbClient } = await createAuthenticatedContext({
      profile: PATIENT_A,
      store: failingStore,
      harness,
    });

    await expect(dbClient.initialize()).rejects.toMatchObject({
      code: "KEY_UNAVAILABLE",
    });
    expect(harness.getStats().openCalls).toBe(0);

    // Wrong key decryption failure scenario
    const harnessEncrypted = createMockSqlCipherDriver();
    const firstCtx = await createAuthenticatedContext({
      profile: PATIENT_A,
      harness: harnessEncrypted,
    });
    await firstCtx.dbClient.initialize();
    await firstCtx.dbClient.close();

    const badStore = createMemorySecureStore({
      [SECURE_KEYS.ACCESS_TOKEN]: "acc",
      [SECURE_KEYS.ID_TOKEN]: "id",
      [SECURE_KEYS.REFRESH_TOKEN]: "ref",
      [SECURE_KEYS.EXPIRES_AT_MS]: String(Date.now() + 3_600_000),
      [SECURE_KEYS.DB_ENCRYPTION_KEY]: "0".repeat(64),
    });
    const wrongKeySession = new SecureSessionManager({ store: badStore });
    await wrongKeySession.hydrateFromSecureStore();
    const badDbClient = new EncryptedDatabaseClient({
      sessionManager: wrongKeySession,
      driver: harnessEncrypted.driver,
    });

    await expect(badDbClient.initialize()).rejects.toBeInstanceOf(
      DatabaseSecurityError
    );
    await expect(badDbClient.initialize()).rejects.toMatchObject({
      code: "DECRYPTION_FAILED",
    });
    expect(badDbClient.isInitialized()).toBe(false);
  });
});

describe("Stage M2 — Serialized Transactions, Foreign Keys & Migration Idempotency", () => {
  it("runs migrations idempotently without duplicate entries", async () => {
    const { dbClient } = await createAuthenticatedContext({
      profile: PATIENT_A,
    });

    const db = await dbClient.initialize();
    const v1 = await runDatabaseMigrations(db);
    const v2 = await runDatabaseMigrations(db);

    expect(v1).toBe(CURRENT_SCHEMA_VERSION);
    expect(v2).toBe(CURRENT_SCHEMA_VERSION);

    const applied = await getAppliedMigrations(db);
    expect(applied).toHaveLength(CURRENT_SCHEMA_VERSION);
  });

  it("serializes concurrent transactions without interleaving and preserves foreign keys on the active connection", async () => {
    const { dbClient, repos } = await createAuthenticatedContext({
      profile: PATIENT_A,
    });
    await repos.profiles.upsertCurrentProfile();

    const trace: string[] = [];
    const tx1 = dbClient.withExclusiveTransaction(async (txn) => {
      trace.push("tx1:start");
      const fk = await txn.getFirstAsync<{ foreign_keys: number }>(
        "PRAGMA foreign_keys;"
      );
      expect(fk?.foreign_keys).toBe(1);
      await new Promise((r) => setTimeout(r, 20));
      trace.push("tx1:end");
    });

    const tx2 = dbClient.withExclusiveTransaction(async (txn) => {
      trace.push("tx2:start");
      await expect(
        txn.runAsync(
          "INSERT INTO sync_metadata (owner_user_id, entity_key, cursor, updated_at) VALUES (?, ?, ?, ?);",
          ["nonexistent-fk-owner", "doctors", "c1", "2026-12-07T00:00:00Z"]
        )
      ).rejects.toThrow(/FOREIGN KEY constraint failed/i);
      trace.push("tx2:end");
    });

    await Promise.all([tx1, expect(tx2).resolves.toBeUndefined()]);
    expect(trace).toEqual(["tx1:start", "tx1:end", "tx2:start", "tx2:end"]);
  });

  it("rolls back the full transaction if any write fails and preserves original error", async () => {
    const { repos, dbClient } = await createAuthenticatedContext({
      profile: PATIENT_A,
    });

    const validAppt: AppointmentView = { ...APPT_PATIENT_A };
    const unauthorizedAppt: AppointmentView = {
      ...APPT_PATIENT_A,
      appointmentId: "appt-b-intrusion",
      patientId: "pat-b",
    };

    await expect(
      repos.appointments.upsertAppointments([validAppt, unauthorizedAppt])
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    await expect(repos.appointments.listCachedAppointments()).resolves.toEqual(
      []
    );

    await repos.profiles.upsertCurrentProfile();

    await expect(
      dbClient.withExclusiveTransaction(async (txn) => {
        await txn.runAsync(
          "INSERT INTO sync_metadata (owner_user_id, entity_key, cursor, updated_at) VALUES (?, ?, ?, ?);",
          [PATIENT_A.userId, "appointments", "cur-1", "2026-12-07T00:00:00Z"]
        );
        throw new Error("Simulated disk write interruption");
      })
    ).rejects.toThrow(/Simulated disk write interruption/);

    await expect(
      repos.syncMetadata.getMetadata("appointments")
    ).resolves.toBeNull();
  });
});

describe("Stage M2 — Deletion Edge Cases, Cold-Start Recovery & Wipe Races", () => {
  it("handles missing or already-deleted database cleanly while preserving WIPE_PENDING on real filesystem failures", async () => {
    // 1) Database never created -> DatabaseNotFoundException ignored cleanly
    const neverOpenedHarness = createMockSqlCipherDriver();
    const ctx1 = await createAuthenticatedContext({
      profile: PATIENT_A,
      harness: neverOpenedHarness,
    });
    const logoutNeverOpened = await ctx1.session.performFailClosedLogout("manual");
    expect(logoutNeverOpened).toEqual({ ok: true, wipePending: false });
    expect(neverOpenedHarness.getStats().deleteCalls).toBe(1);

    // 2) Database created, wiped once, then wiped a second time when already deleted
    const doubleWipeHarness = createMockSqlCipherDriver();
    const ctx2 = await createAuthenticatedContext({
      profile: PATIENT_A,
      harness: doubleWipeHarness,
    });
    await ctx2.repos.appointments.upsertAppointments([APPT_PATIENT_A]);
    const res1 = await ctx2.session.performFailClosedLogout("manual");
    expect(res1).toEqual({ ok: true, wipePending: false });
    expect(doubleWipeHarness.getStats().hasFileOnDisk).toBe(false);

    // Repeating wipe when DB file is already gone must still succeed cleanly
    await expect(ctx2.dbClient.wipeAndDeleteDatabase()).resolves.toBeUndefined();

    // 3) Real DeleteDatabaseFileException -> preserves WIPE_PENDING and recovers on retry
    const fsErr = new Error(
      `Unable to delete the database file for '${SECURE_DATABASE_NAME}' database`
    );
    fsErr.name = "DeleteDatabaseFileException";
    const failingFsHarness = createMockSqlCipherDriver({
      failDeleteError: fsErr,
    });
    const ctx3 = await createAuthenticatedContext({
      profile: PATIENT_A,
      harness: failingFsHarness,
    });
    await ctx3.repos.appointments.upsertAppointments([APPT_PATIENT_A]);

    const failedLogout = await ctx3.session.performFailClosedLogout("manual");
    expect(failedLogout.ok).toBe(false);
    expect(failedLogout.wipePending).toBe(true);
    expect(ctx3.store.data.get(SECURE_KEYS.WIPE_PENDING)).toBe("true");
    expect(ctx3.store.data.get(SECURE_KEYS.DB_ENCRYPTION_KEY)).toBeUndefined();

    failingFsHarness.setFailDeleteError(null);
    const retry = await ctx3.session.completePendingWipe();
    expect(retry).toEqual({ ok: true, wipePending: false });
    expect(ctx3.store.data.get(SECURE_KEYS.WIPE_PENDING)).toBeUndefined();
    expect(failingFsHarness.getStats().hasFileOnDisk).toBe(false);
  });

  it("completes cold-start WIPE_PENDING recovery via authApi.hydrateSession() even with no prior EncryptedDatabaseClient construction", async () => {
    const store = createMemorySecureStore({
      [SECURE_KEYS.WIPE_PENDING]: "true",
      [SECURE_KEYS.DB_ENCRYPTION_KEY]: "a".repeat(64),
    });

    // Simulate app restart with fresh SecureSessionManager + createMobileAuthApi ONLY (no EncryptedDatabaseClient)
    const freshSession = new SecureSessionManager({ store });
    const harness = createMockSqlCipherDriver({ initiallyHasFileOnDisk: true });
    const apiClient = createMobileApiClient({
      apiBaseUrl: "https://api.example.com",
      sessionManager: freshSession,
    });
    const authApi = createMobileAuthApi({
      apiClient,
      sessionManager: freshSession,
      deleteDatabaseAsync: (name) => harness.driver.deleteDatabaseAsync(name),
    });

    await expect(authApi.hydrateSession()).resolves.toBeNull();
    expect(harness.getStats().deleteCalls).toBe(1);
    expect(harness.getStats().hasFileOnDisk).toBe(false);
    expect(store.data.get(SECURE_KEYS.WIPE_PENDING)).toBeUndefined();
    expect(store.data.get(SECURE_KEYS.DB_ENCRYPTION_KEY)).toBeUndefined();

    // Verify cold-start keeps WIPE_PENDING if file deletion genuinely fails
    const fsErr = new Error(
      `Unable to delete the database file for '${SECURE_DATABASE_NAME}' database`
    );
    fsErr.name = "DeleteDatabaseFileException";
    const failingHarness = createMockSqlCipherDriver({
      initiallyHasFileOnDisk: true,
      failDeleteError: fsErr,
    });
    const failStore = createMemorySecureStore({
      [SECURE_KEYS.WIPE_PENDING]: "true",
    });
    const failSession = new SecureSessionManager({ store: failStore });
    const failAuth = createMobileAuthApi({
      apiClient: createMobileApiClient({
        apiBaseUrl: "https://api.example.com",
        sessionManager: failSession,
      }),
      sessionManager: failSession,
      deleteDatabaseAsync: (name) => failingHarness.driver.deleteDatabaseAsync(name),
    });

    await expect(failAuth.hydrateSession()).resolves.toBeNull();
    expect(failSession.isWipePending()).toBe(true);
    expect(failStore.data.get(SECURE_KEYS.WIPE_PENDING)).toBe("true");
  });

  it("handles logout during pending initialize(), active transaction, and closeAsync() failures fail-closed", async () => {
    // A) Logout while initialize() is awaiting openDatabaseAsync
    const slowHarness = createMockSqlCipherDriver({ openDelayMs: 30 });
    const ctxInit = await createAuthenticatedContext({
      profile: PATIENT_A,
      harness: slowHarness,
    });

    const initPromise = ctxInit.dbClient.initialize();
    const logoutPromise = ctxInit.session.performFailClosedLogout("manual");

    await expect(initPromise).rejects.toMatchObject({
      code: "WIPE_PENDING",
    });
    await expect(logoutPromise).resolves.toEqual({
      ok: true,
      wipePending: false,
    });
    expect(slowHarness.getStats().openConnectionCount).toBe(0);
    expect(slowHarness.getStats().hasPersistedDb).toBe(false);
    expect(ctxInit.dbClient.isInitialized()).toBe(false);

    // B) Logout while a transaction is active: waits for active tx to settle, blocks new tx immediately, closes, then deletes
    const txHarness = createMockSqlCipherDriver();
    const ctxTx = await createAuthenticatedContext({
      profile: PATIENT_A,
      harness: txHarness,
    });
    await ctxTx.repos.profiles.upsertCurrentProfile();

    let releaseTx!: () => void;
    let enteredTx!: () => void;
    const txEntered = new Promise<void>((r) => {
      enteredTx = r;
    });

    const activeTx = ctxTx.dbClient.withExclusiveTransaction(async (txn) => {
      enteredTx();
      await new Promise<void>((r) => {
        releaseTx = r;
      });
      await txn.runAsync(
        "INSERT INTO sync_metadata (owner_user_id, entity_key, cursor, updated_at) VALUES (?, ?, ?, ?);",
        [PATIENT_A.userId, "doctors", "cur-x", "2026-12-07T00:00:00Z"]
      );
    });

    await txEntered;
    const txLogout = ctxTx.session.performFailClosedLogout("manual");

    // New operation immediately rejected while wipe is active
    await expect(
      ctxTx.dbClient.withExclusiveTransaction(async () => undefined)
    ).rejects.toMatchObject({ code: "WIPE_PENDING" });
    // Database must NOT have been deleted while transaction is still open
    expect(txHarness.getStats().deleteCalls).toBe(0);

    releaseTx();
    await activeTx;
    await expect(txLogout).resolves.toEqual({ ok: true, wipePending: false });
    expect(txHarness.getStats().openConnectionCount).toBe(0);
    expect(txHarness.getStats().deleteCalls).toBe(1);

    // C) closeAsync() failure must propagate error, skip deleteDatabaseAsync, keep WIPE_PENDING, and succeed on retry
    const closeFailHarness = createMockSqlCipherDriver({ failCloseOnce: true });
    const ctxCloseFail = await createAuthenticatedContext({
      profile: PATIENT_A,
      harness: closeFailHarness,
    });
    await ctxCloseFail.repos.appointments.upsertAppointments([APPT_PATIENT_A]);

    const failedCloseLogout =
      await ctxCloseFail.session.performFailClosedLogout("manual");
    expect(failedCloseLogout.ok).toBe(false);
    expect(failedCloseLogout.wipePending).toBe(true);
    expect(closeFailHarness.getStats().deleteCalls).toBe(0);
    expect(closeFailHarness.getStats().openConnectionCount).toBe(1);
    expect(ctxCloseFail.dbClient.isInitialized()).toBe(false);

    const retryClose = await ctxCloseFail.session.completePendingWipe();
    expect(retryClose).toEqual({ ok: true, wipePending: false });
    expect(closeFailHarness.getStats().openConnectionCount).toBe(0);
    expect(closeFailHarness.getStats().deleteCalls).toBe(1);
  });
});

describe("Stage M2 — Repositories, Role Isolation & Rapid Account Switch Revalidation", () => {
  it("supports parameterized CRUD/upsert/pagination across repositories", async () => {
    const { repos } = await createAuthenticatedContext({ profile: PATIENT_A });

    const xssSqliSearch = "Cardio%' OR 1=1; DROP TABLE appointments_cache; --";
    await repos.doctors.upsertDoctors([
      SAMPLE_DOCTOR,
      {
        ...SAMPLE_DOCTOR,
        doctorId: "doc-2",
        userId: "doc-user-2",
        name: "Dr. Rao",
        specialty: "Dermatology",
      },
    ]);
    await repos.doctors.replaceDoctorSlotsForDate({
      doctorId: "doc-1",
      date: "2026-12-10",
      slots: [
        SAMPLE_SLOT,
        {
          ...SAMPLE_SLOT,
          slotId: "slot-doc-1-2026-12-10-0930",
          startTime: "09:30",
          endTime: "10:00",
          startMinutes: 570,
          endMinutes: 600,
          status: "BOOKED",
        },
      ],
    });

    await expect(
      repos.doctors.listCachedDoctors({ search: xssSqliSearch })
    ).resolves.toEqual([]);
    await expect(
      repos.doctors.listCachedDoctors({ limit: 1, offset: 1 })
    ).resolves.toMatchObject([{ doctorId: "doc-2" }]);
    await expect(
      repos.doctors.listDoctorSlots({
        doctorId: "doc-1",
        date: "2026-12-10",
        onlyAvailable: true,
      })
    ).resolves.toMatchObject([{ slotId: SAMPLE_SLOT.slotId }]);

    await repos.appointments.upsertAppointments([
      APPT_PATIENT_A,
      {
        ...APPT_PATIENT_A,
        appointmentId: "appt-a-2",
        date: "2026-12-11",
        status: "COMPLETED",
      },
    ]);
    await expect(
      repos.appointments.listCachedAppointments({ status: "COMPLETED" })
    ).resolves.toHaveLength(1);

    await repos.prescriptions.upsertPrescriptions([RX_PATIENT_A]);
    const loadedRx = await repos.prescriptions.listPrescriptionsForAppointment(
      APPT_PATIENT_A.appointmentId
    );
    expect(loadedRx).toHaveLength(1);
    expect(loadedRx[0].medicines[0].name).toBe("Atorvastatin");

    const notif1: SanitizedNotificationView = {
      notificationId: "notif-1",
      category: "APPOINTMENT",
      eventType: "APPOINTMENT_CONFIRMED",
      title: "Appointment Confirmed",
      message: "Your appointment was confirmed.",
      entityType: "APPOINTMENT",
      entityId: "appt-a-1",
      appointmentId: "appt-a-1",
      isRead: false,
      createdAt: "2026-12-07T08:00:00.000Z",
      updatedAt: "2026-12-07T08:00:00.000Z",
    };
    await repos.notifications.upsertNotifications([notif1]);
    await repos.notifications.setNotificationReadState({
      notificationId: "notif-1",
      isRead: true,
      syncStatus: "pending_sync",
    });

    await repos.notifications.upsertNotifications([notif1], {
      preservePendingSync: true,
    });
    await expect(repos.notifications.getUnreadCount()).resolves.toBe(0);

    await repos.syncMetadata.upsertMetadata({
      entityKey: "notifications",
      lastSince: "2026-12-07T08:00:00.000Z",
      unreadCount: 0,
    });
    await expect(
      repos.syncMetadata.getMetadata("notifications")
    ).resolves.toMatchObject({
      entityKey: "notifications",
      unreadCount: 0,
    });
  });

  it("enforces role and ownership isolation for PATIENT, DOCTOR, and blocks ADMIN and pending doctors", async () => {
    const doctorCtx = await createAuthenticatedContext({
      profile: APPROVED_DOCTOR,
    });
    await doctorCtx.repos.appointments.upsertAppointments([APPT_PATIENT_A]);
    await doctorCtx.repos.prescriptions.upsertPrescriptions([RX_PATIENT_A]);

    await expect(
      doctorCtx.repos.appointments.upsertAppointments([
        {
          ...APPT_PATIENT_A,
          appointmentId: "appt-other-doc",
          doctorId: "doc-999",
        },
      ])
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      doctorCtx.repos.prescriptions.upsertPrescriptions([
        {
          ...RX_PATIENT_A,
          prescriptionId: "rx-other-doc",
          doctorId: "doc-999",
        },
      ])
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const pendingCtx = await createAuthenticatedContext({
      profile: PENDING_DOCTOR,
    });
    await expect(
      pendingCtx.repos.appointments.listCachedAppointments()
    ).rejects.toBeInstanceOf(CacheAuthorizationError);

    const adminCtx = await createAuthenticatedContext({
      profile: {
        userId: "admin-1",
        email: "admin@example.com",
        name: "Admin",
        role: "ADMIN",
        emailVerified: true,
        approvalStatus: "ACTIVE",
      },
    });
    await expect(
      adminCtx.repos.prescriptions.listCachedPrescriptions()
    ).rejects.toMatchObject({ code: "ADMIN_WEB_ONLY" });
  });

  it("aborts a queued old-user operation when logout -> rapid login by another user happens while waiting for lock", async () => {
    const harness = createMockSqlCipherDriver();
    const store = createMemorySecureStore();
    const session = new SecureSessionManager({
      store,
      nowMs: () => 1_700_000_000_000,
    });
    await session.setLoginTokens({
      accessToken: "acc-a",
      idToken: "id-a",
      refreshToken: "ref-a",
      expiresIn: 3600,
      user: {
        userId: PATIENT_A.userId,
        email: PATIENT_A.email,
        name: PATIENT_A.name,
        role: PATIENT_A.role,
      },
    });
    session.setAuthoritativeProfile(PATIENT_A);

    const dbClient = new EncryptedDatabaseClient({
      sessionManager: session,
      driver: harness.driver,
    });
    const repos = createMobileOfflineRepositories({
      dbClient,
      sessionManager: session,
    });

    await repos.profiles.upsertCurrentProfile();

    // Hold the DB transaction lock while Patient A logs out and Patient B signs in rapidly
    let releaseBlocker!: () => void;
    let blockerEntered!: () => void;
    const enteredPromise = new Promise<void>((r) => {
      blockerEntered = r;
    });

    const blockerTx = dbClient.withExclusiveTransaction(async () => {
      blockerEntered();
      await new Promise<void>((r) => {
        releaseBlocker = r;
      });
    });

    await enteredPromise;

    // Queue an operation captured as Patient A BEFORE rapid switch
    const queuedPatientAWrite = repos.appointments.upsertAppointments([
      APPT_PATIENT_A,
    ]);

    // Simulate rapid session replacement (logout + Patient B sign-in) without wiping yet
    await session.setLoginTokens({
      accessToken: "acc-b",
      idToken: "id-b",
      refreshToken: "ref-b",
      expiresIn: 3600,
      user: {
        userId: PATIENT_B.userId,
        email: PATIENT_B.email,
        name: PATIENT_B.name,
        role: PATIENT_B.role,
      },
    });
    session.setAuthoritativeProfile(PATIENT_B);

    releaseBlocker();
    await blockerTx;

    await expect(queuedPatientAWrite).rejects.toMatchObject({
      name: "CacheAuthorizationError",
      code: "UNAUTHORIZED",
    });

    // Patient B can now safely read/write their own cache with zero Patient A contamination
    await expect(
      repos.appointments.listCachedAppointments()
    ).resolves.toEqual([]);
  });

  it("isolates cache completely when switching accounts without prior file deletion", async () => {
    const sharedHarness = createMockSqlCipherDriver();
    const firstUserCtx = await createAuthenticatedContext({
      profile: PATIENT_A,
      harness: sharedHarness,
    });
    await firstUserCtx.repos.appointments.upsertAppointments([APPT_PATIENT_A]);
    await firstUserCtx.dbClient.close();

    const secondUserCtx = await createAuthenticatedContext({
      profile: PATIENT_B,
      store: firstUserCtx.store,
      harness: sharedHarness,
    });
    await expect(
      secondUserCtx.repos.appointments.listCachedAppointments()
    ).resolves.toEqual([]);
    await expect(
      secondUserCtx.repos.prescriptions.listCachedPrescriptions()
    ).resolves.toEqual([]);
  });
});
