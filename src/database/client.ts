import * as SQLite from "expo-sqlite";
import {
  CURRENT_SCHEMA_VERSION,
  executeTransactionOnConnection,
  runDatabaseMigrations,
  type SqlDatabaseExecutor,
  type SqlQueryExecutor,
} from "@/database/migrations";
import {
  deleteDatabaseIgnoringNotFound,
  SECURE_DATABASE_NAME,
} from "@/database/sqliteDeleteHelper";
import {
  getDefaultMobileSessionManager,
  type SecureSessionManager,
} from "@/services/auth/secureSession";

export { SECURE_DATABASE_NAME };

const HEX_KEY_256_RE = /^[0-9a-f]{64}$/i;

export type DatabaseSecurityErrorCode =
  | "WIPE_PENDING"
  | "KEY_UNAVAILABLE"
  | "SQLCIPHER_UNAVAILABLE"
  | "DECRYPTION_FAILED"
  | "MIGRATION_FAILED"
  | "DB_UNINITIALIZED"
  | "UNAUTHORIZED";

export class DatabaseSecurityError extends Error {
  public readonly code: DatabaseSecurityErrorCode;

  constructor(code: DatabaseSecurityErrorCode, message: string) {
    super(message);
    this.name = "DatabaseSecurityError";
    this.code = code;
  }
}

export interface SqliteDriver {
  openDatabaseAsync(name: string): Promise<SqlDatabaseExecutor>;
  deleteDatabaseAsync(name: string): Promise<void>;
}

function getDefaultExpoSqliteDriver(): SqliteDriver {
  return {
    openDatabaseAsync: async (name: string) => {
      const db = await SQLite.openDatabaseAsync(name);
      return db as unknown as SqlDatabaseExecutor;
    },
    deleteDatabaseAsync: (name: string) => SQLite.deleteDatabaseAsync(name),
  };
}

export class EncryptedDatabaseClient {
  private readonly session: SecureSessionManager;
  private readonly driver: SqliteDriver;
  private readonly dbName: string;

  private db: SqlDatabaseExecutor | null = null;
  private cipherVersion: string | null = null;
  private schemaVersion = 0;
  private lifecycleEpoch = 0;
  private isWiping = false;
  private inFlightInit: Promise<SqlDatabaseExecutor> | null = null;
  private operationChain: Promise<void> = Promise.resolve();

  constructor(options?: {
    sessionManager?: SecureSessionManager;
    driver?: SqliteDriver;
    dbName?: string;
  }) {
    this.session = options?.sessionManager ?? getDefaultMobileSessionManager();
    this.driver = options?.driver ?? getDefaultExpoSqliteDriver();
    this.dbName = options?.dbName ?? SECURE_DATABASE_NAME;

    // Supersedes cold-start file-only fallback with full handle-close + row-wipe + file-delete.
    this.session.registerCleanupHooks({
      wipeEncryptedLocalData: () => this.wipeAndDeleteDatabase(),
    });
  }

  isInitialized(): boolean {
    return (
      this.db !== null &&
      this.cipherVersion !== null &&
      !this.isWiping &&
      !this.session.isWipePending()
    );
  }

  getCipherVersion(): string | null {
    return this.cipherVersion;
  }

  getSchemaVersion(): number {
    return this.schemaVersion;
  }

  private assertCanUseDatabase(): void {
    if (this.isWiping || this.session.isWipePending()) {
      throw new DatabaseSecurityError(
        "WIPE_PENDING",
        "Encrypted database access is locked until pending secure logout cleanup finishes."
      );
    }
    if (!this.session.hasTokens()) {
      throw new DatabaseSecurityError(
        "UNAUTHORIZED",
        "Authentication session is required before accessing encrypted local cache."
      );
    }
  }

  /**
   * Single-flight encrypted SQLite open -> PRAGMA key -> PRAGMA cipher_version verification ->
   * decryption probe -> WAL/FK pragmas -> versioned migrations on the SAME connection.
   * Fails closed on missing tokens, pending wipe, missing key, inactive SQLCipher,
   * decryption error, or migration failure.
   */
  async initialize(): Promise<SqlDatabaseExecutor> {
    this.assertCanUseDatabase();

    if (this.db && this.cipherVersion) {
      return this.db;
    }

    if (this.inFlightInit) {
      return this.inFlightInit;
    }

    // If an earlier failed wipe left an unclosed handle in `this.db`, refuse reuse until wiped.
    if (this.db && !this.cipherVersion) {
      throw new DatabaseSecurityError(
        "WIPE_PENDING",
        "Encrypted database handle awaits secure cleanup completion."
      );
    }

    const expectedEpoch = this.lifecycleEpoch;
    let initPromise!: Promise<SqlDatabaseExecutor>;

    initPromise = (async (): Promise<SqlDatabaseExecutor> => {
      let keyHex: string;
      try {
        keyHex = await this.session.getOrCreateDbEncryptionKey();
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        if (this.isWiping || this.session.isWipePending() || /wipe completes/i.test(msg)) {
          throw new DatabaseSecurityError(
            "WIPE_PENDING",
            "Encrypted database access is locked until pending secure logout cleanup finishes."
          );
        }
        throw new DatabaseSecurityError(
          "KEY_UNAVAILABLE",
          "Failed to retrieve database encryption key from secure storage."
        );
      }

      if (!HEX_KEY_256_RE.test(keyHex)) {
        throw new DatabaseSecurityError(
          "KEY_UNAVAILABLE",
          "Database encryption key failed format verification."
        );
      }

      let candidateDb: SqlDatabaseExecutor | null = null;
      let candidateClosed = false;

      const closeCandidateStrict = async (): Promise<void> => {
        if (!candidateDb || candidateClosed) return;
        await candidateDb.closeAsync();
        candidateClosed = true;
      };

      try {
        candidateDb = await this.driver.openDatabaseAsync(this.dbName);

        if (
          this.isWiping ||
          this.lifecycleEpoch !== expectedEpoch ||
          this.session.isWipePending() ||
          !this.session.hasTokens()
        ) {
          await closeCandidateStrict();
          throw new DatabaseSecurityError(
            "WIPE_PENDING",
            "Session cleanup occurred during database initialization."
          );
        }

        // Apply 256-bit raw SQLCipher key immediately after open, before any query or DDL.
        await candidateDb.execAsync(`PRAGMA key = "x'${keyHex}'";`);

        // Fail closed unless SQLCipher is genuinely compiled and active on this connection.
        const cipherRow = await candidateDb.getFirstAsync<{
          cipher_version?: string;
        }>("PRAGMA cipher_version;");
        const activeVersion =
          typeof cipherRow?.cipher_version === "string"
            ? cipherRow.cipher_version.trim()
            : "";

        if (!activeVersion) {
          throw new DatabaseSecurityError(
            "SQLCIPHER_UNAVAILABLE",
            "SQLCipher encryption is unavailable in this runtime. Refusing plaintext SQLite fallback."
          );
        }

        // Probe sqlite_master to prove the supplied key can decrypt database pages.
        try {
          await candidateDb.getFirstAsync<{ table_count: number }>(
            "SELECT count(*) AS table_count FROM sqlite_master;"
          );
        } catch {
          throw new DatabaseSecurityError(
            "DECRYPTION_FAILED",
            "Encrypted local database could not be decrypted with the current key."
          );
        }

        await candidateDb.execAsync("PRAGMA foreign_keys = ON;");
        await candidateDb.execAsync("PRAGMA journal_mode = WAL;");

        let appliedVersion: number;
        try {
          appliedVersion = await runDatabaseMigrations(candidateDb);
        } catch {
          throw new DatabaseSecurityError(
            "MIGRATION_FAILED",
            "Encrypted database schema migration failed."
          );
        }

        if (
          this.isWiping ||
          this.lifecycleEpoch !== expectedEpoch ||
          this.session.isWipePending() ||
          !this.session.hasTokens()
        ) {
          await closeCandidateStrict();
          throw new DatabaseSecurityError(
            "WIPE_PENDING",
            "Session cleanup occurred before database initialization finished."
          );
        }

        this.db = candidateDb;
        this.cipherVersion = activeVersion;
        this.schemaVersion = appliedVersion || CURRENT_SCHEMA_VERSION;
        return candidateDb;
      } catch (err) {
        if (candidateDb && !candidateClosed) {
          try {
            await closeCandidateStrict();
          } catch {
            // Preserve handle so wipeAndDeleteDatabase() can retry closeAsync before deleting file.
            this.db = candidateDb;
            this.cipherVersion = null;
            this.schemaVersion = 0;
            throw err;
          }
        }
        if (this.db === candidateDb) {
          this.db = null;
        }
        this.cipherVersion = null;
        this.schemaVersion = 0;

        if (err instanceof DatabaseSecurityError) {
          throw err;
        }
        throw new DatabaseSecurityError(
          "SQLCIPHER_UNAVAILABLE",
          "Failed to initialize encrypted local SQLite database."
        );
      } finally {
        if (this.inFlightInit === initPromise) {
          this.inFlightInit = null;
        }
      }
    })();

    this.inFlightInit = initPromise;
    return initPromise;
  }

  /**
   * Returns the verified encrypted SQLite connection, ensuring session auth & wipe state are valid.
   */
  async requireVerifiedDatabase(): Promise<SqlDatabaseExecutor> {
    this.assertCanUseDatabase();
    return this.initialize();
  }

  /**
   * Runs `task` inside an exclusive serialized `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK`
   * transaction on the SINGLE already-keyed, cipher-verified SQLite connection.
   * Never opens an unkeyed secondary `useNewConnection` transaction handle.
   */
  async withExclusiveTransaction<T>(
    task: (txn: SqlQueryExecutor) => Promise<T>
  ): Promise<T> {
    this.assertCanUseDatabase();

    let result!: T;
    const prev = this.operationChain;
    let release!: () => void;
    const nextGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.operationChain = prev.then(() => nextGate, () => nextGate);

    try {
      await prev;
      this.assertCanUseDatabase();
      const database = await this.initialize();
      this.assertCanUseDatabase();
      result = await executeTransactionOnConnection(database, task);
      return result;
    } finally {
      release();
    }
  }

  async close(): Promise<void> {
    this.lifecycleEpoch += 1;
    const pendingInit = this.inFlightInit;
    const pendingOps = this.operationChain;
    await Promise.allSettled([
      pendingInit ?? Promise.resolve(),
      pendingOps,
    ]);
    this.inFlightInit = null;

    const handle = this.db;
    this.cipherVersion = null;
    this.schemaVersion = 0;
    if (handle) {
      await handle.closeAsync();
      this.db = null;
    }
  }

  /**
   * Fail-closed logout database cleanup:
   * 1) Immediately increment epoch and mark wiping so no new initialization/transaction can start.
   * 2) Wait for any in-flight initialization and active serialized operation to settle cleanly.
   * 3) Best-effort clear cached rows, then strictly close the handle (never swallowing close errors).
   * 4) Delete `.db` (plus WAL/SHM) via expo-sqlite, treating DatabaseNotFoundException as already deleted.
   */
  async wipeAndDeleteDatabase(): Promise<void> {
    this.lifecycleEpoch += 1;
    this.isWiping = true;

    const pendingInit = this.inFlightInit;
    const pendingOps = this.operationChain;

    try {
      await Promise.allSettled([
        pendingInit ?? Promise.resolve(),
        pendingOps,
      ]);
      this.inFlightInit = null;

      const handle = this.db;
      this.cipherVersion = null;
      this.schemaVersion = 0;

      if (handle) {
        try {
          await executeTransactionOnConnection(handle, async (txn) => {
            await txn.execAsync("DELETE FROM sync_queue;");
            await txn.execAsync("DELETE FROM sync_metadata;");
            await txn.execAsync("DELETE FROM notifications_cache;");
            await txn.execAsync("DELETE FROM prescriptions_cache;");
            await txn.execAsync("DELETE FROM appointments_cache;");
            await txn.execAsync("DELETE FROM doctor_slots_cache;");
            await txn.execAsync("DELETE FROM doctors_cache;");
            await txn.execAsync("DELETE FROM cached_profiles;");
          });
        } catch {
          // Proceed to close handle and delete encrypted database file even if row wipe fails
        }

        // Propagate closeAsync errors so `deleteDatabaseAsync` isn't invoked on an open DB
        // and WIPE_PENDING stays active until cleanup succeeds.
        await handle.closeAsync();
        this.db = null;
      }

      await deleteDatabaseIgnoringNotFound(
        (name) => this.driver.deleteDatabaseAsync(name),
        this.dbName
      );
    } finally {
      this.isWiping = false;
    }
  }
}

let defaultEncryptedDatabaseClient: EncryptedDatabaseClient | undefined;

export function getDefaultEncryptedDatabaseClient(): EncryptedDatabaseClient {
  if (!defaultEncryptedDatabaseClient) {
    defaultEncryptedDatabaseClient = new EncryptedDatabaseClient();
  }
  return defaultEncryptedDatabaseClient;
}
