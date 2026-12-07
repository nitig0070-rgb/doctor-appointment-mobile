export type SqlBindValue = string | number | null | Uint8Array | boolean;

export interface SqlRunResult {
  changes: number;
  lastInsertRowId: number;
}

export interface SqlQueryExecutor {
  execAsync(source: string): Promise<void>;
  runAsync(source: string, params?: SqlBindValue[]): Promise<SqlRunResult>;
  getFirstAsync<T>(source: string, params?: SqlBindValue[]): Promise<T | null>;
  getAllAsync<T>(source: string, params?: SqlBindValue[]): Promise<T[]>;
}

export interface SqlDatabaseExecutor extends SqlQueryExecutor {
  closeAsync(): Promise<void>;
}

/**
 * Runs a unit of work inside a `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` transaction
 * on the same already-keyed, cipher-verified SQLite connection (avoiding `expo-sqlite`
 * `withExclusiveTransactionAsync()`, which opens a new unkeyed connection).
 */
export async function executeTransactionOnConnection<T>(
  db: SqlQueryExecutor,
  task: (txn: SqlQueryExecutor) => Promise<T>
): Promise<T> {
  await db.execAsync("BEGIN IMMEDIATE;");
  try {
    const result = await task(db);
    await db.execAsync("COMMIT;");
    return result;
  } catch (err) {
    try {
      await db.execAsync("ROLLBACK;");
    } catch {
      // SQLite may already have rolled back automatically; preserve the original failure.
    }
    throw err;
  }
}

export interface SqlMigrationDefinition {
  version: number;
  name: string;
  statements: readonly string[];
}

export interface AppliedMigrationRecord {
  version: number;
  name: string;
  applied_at: string;
}

export const CURRENT_SCHEMA_VERSION = 2;

/**
 * Ordered, idempotent Stage M2 SQLite schema migrations.
 * All application tables scope rows by authenticated `owner_user_id` referencing `cached_profiles`,
 * ensuring strict per-user isolation and clean cascade cleanup on logout or account switching.
 * Raw report binaries, payment credentials, OTPs, and encryption keys are explicitly excluded.
 */
export const DATABASE_MIGRATIONS: readonly SqlMigrationDefinition[] = [
  {
    version: 1,
    name: "m2_initial_encrypted_offline_cache",
    statements: [
      `CREATE TABLE IF NOT EXISTS cached_profiles (
        owner_user_id TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('PATIENT', 'DOCTOR')),
        email_verified INTEGER NOT NULL CHECK (email_verified IN (0, 1)),
        approval_status TEXT NOT NULL,
        doctor_id TEXT,
        cached_at TEXT NOT NULL
      );`,

      `CREATE TABLE IF NOT EXISTS doctors_cache (
        owner_user_id TEXT NOT NULL,
        doctor_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        specialty TEXT NOT NULL,
        qualifications TEXT NOT NULL,
        experience_years INTEGER NOT NULL,
        consultation_fee_inr INTEGER NOT NULL,
        approval_status TEXT NOT NULL CHECK (approval_status = 'APPROVED'),
        version INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        cached_at TEXT NOT NULL,
        PRIMARY KEY (owner_user_id, doctor_id),
        FOREIGN KEY (owner_user_id) REFERENCES cached_profiles(owner_user_id) ON DELETE CASCADE
      );`,

      `CREATE INDEX IF NOT EXISTS idx_doctors_cache_owner_specialty
        ON doctors_cache (owner_user_id, specialty, name);`,

      `CREATE TABLE IF NOT EXISTS doctor_slots_cache (
        owner_user_id TEXT NOT NULL,
        slot_id TEXT NOT NULL,
        doctor_id TEXT NOT NULL,
        date TEXT NOT NULL,
        start_time TEXT NOT NULL,
        end_time TEXT NOT NULL,
        start_minutes INTEGER NOT NULL,
        end_minutes INTEGER NOT NULL,
        duration_minutes INTEGER NOT NULL,
        timezone TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('AVAILABLE', 'BOOKED', 'BLOCKED')),
        appointment_id TEXT,
        version INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        cached_at TEXT NOT NULL,
        PRIMARY KEY (owner_user_id, slot_id),
        FOREIGN KEY (owner_user_id) REFERENCES cached_profiles(owner_user_id) ON DELETE CASCADE
      );`,

      `CREATE INDEX IF NOT EXISTS idx_doctor_slots_lookup
        ON doctor_slots_cache (owner_user_id, doctor_id, date, start_minutes);`,

      `CREATE TABLE IF NOT EXISTS appointments_cache (
        owner_user_id TEXT NOT NULL,
        appointment_id TEXT NOT NULL,
        patient_id TEXT NOT NULL,
        patient_name TEXT NOT NULL,
        doctor_id TEXT NOT NULL,
        doctor_name TEXT NOT NULL,
        specialty TEXT NOT NULL,
        date TEXT NOT NULL,
        start_time TEXT NOT NULL,
        end_time TEXT NOT NULL,
        reason TEXT,
        status TEXT NOT NULL CHECK (status IN ('PENDING', 'CONFIRMED', 'REJECTED', 'CANCELLED', 'COMPLETED', 'PENDING_LOCAL')),
        payment_status TEXT NOT NULL CHECK (payment_status IN ('UNPAID', 'ORDER_CREATED', 'AUTHORIZED', 'PAID', 'FAILED', 'REFUND_PENDING', 'PARTIALLY_REFUNDED', 'REFUNDED')),
        consultation_fee_inr INTEGER,
        version INTEGER,
        status_reason TEXT,
        sync_status TEXT NOT NULL DEFAULT 'synced' CHECK (sync_status IN ('synced', 'pending_sync', 'failed')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        cached_at TEXT NOT NULL,
        PRIMARY KEY (owner_user_id, appointment_id),
        FOREIGN KEY (owner_user_id) REFERENCES cached_profiles(owner_user_id) ON DELETE CASCADE
      );`,

      `CREATE INDEX IF NOT EXISTS idx_appointments_owner_date
        ON appointments_cache (owner_user_id, date DESC, start_time DESC, appointment_id);`,

      `CREATE INDEX IF NOT EXISTS idx_appointments_owner_status
        ON appointments_cache (owner_user_id, status, date DESC);`,

      `CREATE TABLE IF NOT EXISTS prescriptions_cache (
        owner_user_id TEXT NOT NULL,
        prescription_id TEXT NOT NULL,
        appointment_id TEXT NOT NULL,
        patient_id TEXT NOT NULL,
        doctor_id TEXT NOT NULL,
        current_version INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'AMENDED')),
        prescribed_date TEXT NOT NULL,
        medicines_json TEXT NOT NULL,
        diagnosis_summary TEXT,
        clinical_notes TEXT,
        follow_up_date TEXT,
        referenced_report_ids_json TEXT,
        created_by_doctor_id TEXT NOT NULL,
        last_amended_by_doctor_id TEXT,
        amendment_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        cached_at TEXT NOT NULL,
        PRIMARY KEY (owner_user_id, prescription_id),
        FOREIGN KEY (owner_user_id) REFERENCES cached_profiles(owner_user_id) ON DELETE CASCADE
      );`,

      `CREATE INDEX IF NOT EXISTS idx_prescriptions_owner_appt
        ON prescriptions_cache (owner_user_id, appointment_id, updated_at DESC);`,

      `CREATE INDEX IF NOT EXISTS idx_prescriptions_owner_date
        ON prescriptions_cache (owner_user_id, prescribed_date DESC, prescription_id);`,

      `CREATE TABLE IF NOT EXISTS notifications_cache (
        owner_user_id TEXT NOT NULL,
        notification_id TEXT NOT NULL,
        category TEXT NOT NULL CHECK (category IN ('APPOINTMENT', 'REPORT', 'PRESCRIPTION', 'PAYMENT', 'SYSTEM')),
        event_type TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        entity_type TEXT NOT NULL CHECK (entity_type IN ('APPOINTMENT', 'REPORT', 'PRESCRIPTION', 'PAYMENT', 'DOCTOR')),
        entity_id TEXT NOT NULL,
        appointment_id TEXT,
        is_read INTEGER NOT NULL CHECK (is_read IN (0, 1)),
        read_at TEXT,
        sync_status TEXT NOT NULL DEFAULT 'synced' CHECK (sync_status IN ('synced', 'pending_sync', 'failed')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        cached_at TEXT NOT NULL,
        PRIMARY KEY (owner_user_id, notification_id),
        FOREIGN KEY (owner_user_id) REFERENCES cached_profiles(owner_user_id) ON DELETE CASCADE
      );`,

      `CREATE INDEX IF NOT EXISTS idx_notifications_owner_created
        ON notifications_cache (owner_user_id, created_at DESC, notification_id DESC);`,

      `CREATE INDEX IF NOT EXISTS idx_notifications_owner_unread
        ON notifications_cache (owner_user_id, is_read, created_at DESC);`,

      `CREATE TABLE IF NOT EXISTS sync_metadata (
        owner_user_id TEXT NOT NULL,
        entity_key TEXT NOT NULL,
        cursor TEXT,
        last_synced_at TEXT,
        last_since TEXT,
        unread_count INTEGER,
        extra_json TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (owner_user_id, entity_key),
        FOREIGN KEY (owner_user_id) REFERENCES cached_profiles(owner_user_id) ON DELETE CASCADE
      );`,
    ],
  },
  {
    version: 2,
    name: "m3_offline_sync_queue_and_draft_errors",
    statements: [
      `ALTER TABLE appointments_cache ADD COLUMN local_error_code TEXT;`,
      `ALTER TABLE appointments_cache ADD COLUMN local_error_message TEXT;`,

      `CREATE TABLE IF NOT EXISTS sync_queue (
        queue_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        entity_type TEXT NOT NULL CHECK (entity_type IN ('APPOINTMENT', 'NOTIFICATION')),
        entity_id TEXT NOT NULL,
        mutation_type TEXT NOT NULL CHECK (mutation_type IN (
          'CREATE_APPOINTMENT',
          'MARK_NOTIFICATION_READ',
          'MARK_NOTIFICATION_UNREAD',
          'MARK_ALL_NOTIFICATIONS_READ'
        )),
        payload_json TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        retry_count INTEGER NOT NULL DEFAULT 0,
        next_retry_at TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'syncing', 'failed')),
        last_error_code TEXT,
        last_error_message TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (owner_user_id, queue_id),
        FOREIGN KEY (owner_user_id) REFERENCES cached_profiles(owner_user_id) ON DELETE CASCADE
      );`,

      `CREATE INDEX IF NOT EXISTS idx_sync_queue_owner_status_created
        ON sync_queue (owner_user_id, status, created_at ASC, queue_id ASC);`,

      `CREATE INDEX IF NOT EXISTS idx_sync_queue_owner_entity
        ON sync_queue (owner_user_id, entity_type, entity_id, status);`,
    ],
  },
];

/**
 * Executes pending schema migrations inside a transaction on the active keyed connection.
 * Safe and idempotent when invoked repeatedly on startup.
 */
export async function runDatabaseMigrations(
  db: SqlDatabaseExecutor,
  migrations: readonly SqlMigrationDefinition[] = DATABASE_MIGRATIONS,
  nowIso: () => string = () => new Date().toISOString()
): Promise<number> {
  await db.execAsync(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );`
  );

  const existing = await db.getAllAsync<{ version: number }>(
    "SELECT version FROM schema_migrations ORDER BY version ASC;"
  );
  const appliedVersions = new Set(existing.map((row) => row.version));

  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  let highestVersion = existing.length > 0 ? Math.max(...existing.map((r) => r.version)) : 0;

  for (const migration of sorted) {
    if (appliedVersions.has(migration.version)) {
      continue;
    }

    await executeTransactionOnConnection(db, async (txn) => {
      for (const stmt of migration.statements) {
        await txn.execAsync(stmt);
      }
      await txn.runAsync(
        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?);",
        [migration.version, migration.name, nowIso()]
      );
    });

    appliedVersions.add(migration.version);
    if (migration.version > highestVersion) {
      highestVersion = migration.version;
    }
  }

  return highestVersion;
}

export async function getAppliedMigrations(
  db: SqlQueryExecutor
): Promise<AppliedMigrationRecord[]> {
  return db.getAllAsync<AppliedMigrationRecord>(
    "SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC;"
  );
}
