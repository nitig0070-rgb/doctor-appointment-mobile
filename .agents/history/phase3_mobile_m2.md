# Phase 3 Mobile — Stage M2 History (`doctor-appointment-mobile`)

**Status:** Implemented & security-hardened locally — Pending commit approval (do NOT commit, push, deploy, or start M3)

## 1. Scope & Files Implemented

### API DTO Extension
- `src/types/api.ts`: Added `MedicineItem`, `PrescriptionStatus`, `PrescriptionView`, and `PrescriptionVersionView` matching `doctor-appointment-web/backend/src/services/prescriptionService.ts` and `repositories/prescriptionRepository.ts`.

### Encrypted SQLite, Security Hardening & Migrations
- `src/database/sqliteDeleteHelper.ts`: Defines `SECURE_DATABASE_NAME` (`doctor_appointment_secure.db`), native `DatabaseNotFoundException` matching (`isDatabaseNotFoundError()`), and `deleteDatabaseIgnoringNotFound()` so missing/already-deleted DB files do not leave `WIPE_PENDING` stuck while preserving real filesystem/lock errors.
- `src/database/client.ts`:
  - `EncryptedDatabaseClient` with single-flight `initialize()`, `assertCanUseDatabase()` enforcing both `!isWiping && !session.isWipePending()` AND `session.hasTokens()`, `DatabaseSecurityError`, an exclusive async operation/transaction mutex (`operationChain`) executing `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` via `executeTransactionOnConnection()` on the **single already-keyed connection** (eliminating `expo-sqlite` `withExclusiveTransactionAsync()` which opens a new unkeyed connection with `useNewConnection: true`), and `wipeAndDeleteDatabase()`.
  - `wipeAndDeleteDatabase()` sets `isWiping = true` and increments `lifecycleEpoch` immediately, awaits in-flight initialization and active transactions before closing handles, propagates `closeAsync()` errors fail-closed (never swallowing open-handle failures or leaving `DB` exposed), and deletes the DB file via `deleteDatabaseIgnoringNotFound()`.
- `src/database/migrations.ts`:
  - Versioned, idempotent `runDatabaseMigrations()` tracked in `schema_migrations` (`CURRENT_SCHEMA_VERSION = 1`), executing migration transactions via `executeTransactionOnConnection()` on the single keyed connection.
  - Creates `cached_profiles`, `doctors_cache`, `doctor_slots_cache`, `appointments_cache`, `prescriptions_cache`, `notifications_cache`, and `sync_metadata`, all scoped by `owner_user_id` with `FOREIGN KEY (owner_user_id) REFERENCES cached_profiles(owner_user_id) ON DELETE CASCADE`, strict `CHECK` constraints, and query indexes.
- `src/services/auth/secureSession.ts` & `src/services/auth/authApi.ts`:
  - Added `registerDefaultDatabaseWipeHook()` and `createDefaultColdStartDbWipeHook()`, automatically pre-registered on `getDefaultMobileSessionManager()` and inside `createMobileAuthApi()` so cold-start `WIPE_PENDING` recovery deletes `doctor_appointment_secure.db` even when `EncryptedDatabaseClient` has not been instantiated yet.

### Role Isolation & Repositories
- `src/database/accessControl.ts`:
  - `requireAuthorizedMobileActor(sessionManager)` derives identity and role solely from `sessionManager.getAuthoritativeProfile()` (`/me`).
  - `runAuthorizedWriteTransaction()` and `runAuthorizedReadTransaction()` revalidate `requireAuthorizedMobileActor()` and `assertSameActorContext()` **after** acquiring the DB transaction mutex so stale operations queued before logout/rapid account switch abort fail-closed before touching SQLite.
  - Rejects `ADMIN` (`ADMIN_WEB_ONLY`), unverified accounts, `SUSPENDED` accounts, and unapproved `DOCTOR` accounts (`approvalStatus !== "APPROVED"` or missing `doctorId`).
- Typed Repositories:
  - `src/database/profileRepository.ts`
  - `src/database/doctorsRepository.ts`
  - `src/database/appointmentsRepository.ts`
  - `src/database/prescriptionsRepository.ts`
  - `src/database/notificationsRepository.ts`
  - `src/database/syncMetadataRepository.ts`
  - `src/database/index.ts`

### Tests
- `tests/unit/m1AuthAndApi.test.ts` & `tests/types/node-sqlite.d.ts` & `tests/unit/m2EncryptedDatabase.test.ts`:
  - Jest harness mocks native `expo-sqlite` semantics accurately (no secondary `useNewConnection` transaction handle, native `DatabaseNotFoundException` on absent file, `DeleteDatabaseException` if any open connection remains, `closeAsync` failures).
  - Covers `cipher_version` verification, single-keyed-connection transactions, `hasTokens()` guard in `initialize()`, transaction serialization & foreign keys, rollback & error preservation, missing/deleted/failing DB deletions, cold-start `WIPE_PENDING` recovery without prior `EncryptedDatabaseClient` construction, init/transaction/close wipe races, role/ownership isolation, and rapid account-switch revalidation.

## 2. Encryption Verification Limitations
- Jest unit tests mock native `expo-sqlite` SQLCipher bindings and `PRAGMA cipher_version` using Node's `node:sqlite` `DatabaseSync` (`:memory:`).
- **Native AES-256 on-disk SQLCipher encryption is NOT verified in Node/Jest CI.** Device/emulator verification on a native Android build (`useSQLCipher: true`) remains outstanding until the Android build/verification stage is approved.
- Offline mutation queue (`sync_queue`) and connectivity sync engine remain deferred to Stage M3 as specified.

## 3. Interview / Viva Questions & Answers

1. **Why was removing `withExclusiveTransactionAsync()` critical for SQLCipher on Expo SDK 58?**  
   In installed `expo-sqlite@~58.0.18`, `withExclusiveTransactionAsync()` constructs `Transaction.createAsync(db)` with `useNewConnection: true`, opening a fresh native `DatabaseConnection` without `PRAGMA key` or `PRAGMA foreign_keys = ON`. Running `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` serialized behind an app-level async mutex on the single already-keyed connection guarantees every SQL statement and transaction stays encrypted and enforces `ON DELETE CASCADE`.

2. **How do you handle cold-start `WIPE_PENDING` recovery before any DB repository opens?**  
   `getDefaultMobileSessionManager()` and `createMobileAuthApi()` register a safe fallback DB cleanup hook (`createDefaultColdStartDbWipeHook`) using `deleteDatabaseIgnoringNotFound()`, which invokes `SQLite.deleteDatabaseAsync("doctor_appointment_secure.db")` and ignores native `DatabaseNotFoundException` while failing closed on real filesystem/lock errors. Once `EncryptedDatabaseClient` is constructed, it overrides the hook with `wipeAndDeleteDatabase()`.
