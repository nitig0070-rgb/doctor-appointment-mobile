# Increment 9B — Expo Mobile Integration Plan (`doctor-appointment-mobile`)

**Status:** Stage M1 Committed (`694c586`) & Stage M2 Implemented Locally — Pending Review (Do NOT Commit or Start M3)
**Repository:** `doctor-appointment-mobile` (`Expo ~58.1.1` + `React Native 0.88.1` + `React 19.3.0` + `Expo Router ~58.0.34` + `TypeScript ~6.0.3`)  
**Execution Order:** Begins **after** `doctor-appointment-web` Stages `W0 -> W4` are verified complete. Proceed sequentially: **M1 -> M2 -> M3 -> M4**.  
**Constraint:** Do NOT install unapproved packages, stage files, commit, push, or deploy until approved.

---

## 1. Repository, SDK 58 Compatibility & Encrypted Storage Audit

### Expo SDK 58 Package Selection & Installation Commands
All packages will be installed strictly using Expo SDK 58 version alignment (`bundledNativeModules.json`) once approved:

1. **Runtime Native & Offline Packages:**
   ```bash
   npx expo install expo-sqlite expo-secure-store @react-native-community/netinfo expo-crypto
   ```
   - Expected SDK 58 alignment: `expo-sqlite` (`~58.0.x`), `expo-secure-store` (`~58.0.x`), `expo-crypto` (`~58.0.x`), and Expo-compatible `@react-native-community/netinfo`.
2. **Test Dependencies (Expo SDK 58 Compatible):**
   ```bash
   npx expo install jest-expo jest --dev
   npm install --save-dev @testing-library/react-native @types/jest
   ```
3. **Compatibility Verification Commands (Run Immediately After Install):**
   ```bash
   npx expo install --fix
   npx expo-doctor
   ```
4. **Native Config Updates Needed (`app.json`):**
   - Set `"android": { "package": "com.cybernetics.doctorappointment", ... }` for Keystore-backed `expo-secure-store` & Android APK builds.
   - Add `"expo-sqlite"` plugin with `"useSQLCipher": true`.

---

## 2. Encrypted SQLite Security Strategy (Verified for Expo SDK 58)

### Selected Strategy: `expo-sqlite` with Native SQLCipher (`useSQLCipher: true`) + SecureStore 256-Bit Key + Fail-Closed Cipher Verification

| Requirement | Exact Implementation | Security Property |
| :--- | :--- | :--- |
| **Plugin Compilation** | `app.json` plugins: `["expo-sqlite", { "useSQLCipher": true }]` | Compiles SQLCipher AES-256 native libraries into `npx expo prebuild` / Android EAS APK / iOS dev builds. |
| **DB Key Provisioning** | Generate 32 random bytes (`64`-char hex) via `expo-crypto.getRandomBytesAsync(32)`, persisted in hardware-backed `expo-secure-store` under key `docappt_db_key_v1` (never hardcoded or logged). | Key lives only in Android Keystore / iOS Keychain; database file on disk cannot be opened without it. |
| **Open & Key Unlock** | Immediately on `SQLite.openDatabaseAsync("doctor_appointment_secure.db")`, execute `PRAGMA key = '<hex>';` before any DDL/query. | Unlocks encrypted SQLite pages before schema initialization. |
| **Fail-Closed Verification** | Execute `const rows = await db.getAllAsync<{ cipher_version?: string }>("PRAGMA cipher_version;");`. Assert `rows.length > 0 && Boolean(rows[0]?.cipher_version)`. | **Prevents silent unencrypted fallback:** Expo Go ignores `PRAGMA key` silently when SQLCipher isn't compiled. If `cipher_version` is absent, fail closed—**block writing any sensitive medical/appointment/prescription/notification data to SQLite** and require a native/dev/APK build (`npx expo run:android` / EAS APK). |
| **Database Mode** | `PRAGMA journal_mode = WAL;` and `PRAGMA foreign_keys = ON;` after cipher verification. | ACID durability for concurrent reads + outbox writes during sudden app termination. |

*(Note: For unit testing in Jest (`jest-expo` / Node), `client.ts` wraps SQLite calls behind a thin `SqlDatabaseExecutor` interface so encrypted startup, `PRAGMA cipher_version` fail-closed guards, migrations, and repository SQL logic are deterministically tested without needing native C bindings inside Node CI, alongside an APK/emulator native verification check.)*

---

## 3. Verified Backend API Mapping & Mobile Offline Boundaries

Verified against `doctor-appointment-web/backend/src/handlers/`:
- **Auth (`authRoutes.ts`):** `POST /auth/register`, `POST /auth/register/confirm`, `POST /auth/register/resend`, `POST /auth/otp/request`, `POST /auth/otp/verify`, `POST /auth/refresh` (preserve existing `refreshToken`), `GET /me`.
  - Mobile supports `PATIENT` & `DOCTOR` (`ADMIN` login shows an explicit notice directing user to the Web Admin portal).
- **Offline Readable Entities (SQLCipher Cached):**
  - `GET /doctors` & `GET /doctors/:doctorId/slots?date=YYYY-MM-DD`
  - `GET /appointments` (`PATIENT` own / `DOCTOR` assigned paginated)
  - `GET /prescriptions` (`PATIENT` / `DOCTOR` own) & `GET /appointments/:apptId/reports` *(sanitized report metadata only — never download raw report files to public storage)*
  - `GET /notifications` & `GET /notifications/unread-count`
- **Offline Creatable / Mutatable Entities (Queued in `sync_queue`):**
  - **Appointment Booking Request (`POST /appointments`):** Patient books slot offline -> saved locally with `client_temp_id = "local_<uuid>"`, `status = "PENDING_LOCAL"`, `sync_status = "pending_sync"`, visually labeled **"Pending Sync (Offline Draft)"** (NEVER `"Confirmed"`). Sends `Idempotency-Key: <operation_id>`.
  - **Notification Read / Unread Toggle (`PATCH /notifications/:notifId/read|unread`):** Sends `{}` body + `Idempotency-Key: <operation_id>`.
- **Online-Only Blocked Actions:**
  - Razorpay payments (`/payments/*`), report S3 uploads/downloads (`/reports/upload-url`, `/confirm`, `/download-url`), and doctor clinical status changes (`/appointments/:apptId/status`, which does not extract `Idempotency-Key` in backend yet) require active connectivity.

---

## 4. Sequential Logout Cleanup (Fail-Closed Specification)

When signing out (user action or unrecoverable `401` token revocation):
1. **Pause Realtime & Sync Engine:** Close `wsClient` immediately (`1000` clean close), cancel reconnect/retry timers, and await the single-flight `syncEngine` lock (or signal abort on active HTTP `AbortController`) so no late fetch writes back into SQLite or `SecureStore` mid-wipe.
2. **Sequential SQLite + File Wipe (Step 1):**
   - If an unlocked SQLCipher handle is active, run `DELETE FROM` across `appointments`, `doctors`, `doctor_slots`, `prescriptions`, `notifications`, `notification_meta`, and `sync_queue` inside a transaction.
   - Close DB connection (`await db.closeAsync()`) and call `await SQLite.deleteDatabaseAsync("doctor_appointment_secure.db")` so `.db`, `-wal`, and `-shm` files are erased from disk.
3. **Sequential `SecureStore` Wipe (Step 2):**
   - Sequentially delete `accessToken`, `idToken`, `refreshToken`, `userProfile`, `expiresAt`, and `docappt_db_key_v1` via `SecureStore.deleteItemAsync(...)`.
4. **Fail-Closed Verification (Step 3):**
   - Check that every deletion completed without error.
   - If SQLite row delete/file delete fails (e.g., transient OS file handle lock), **still delete `docappt_db_key_v1` + auth tokens** for cryptographic erasure of remaining disk bytes, set a persisted cleanup-pending flag (`SecureStore`), clear in-memory React state to locked/unauthenticated, and retry `deleteDatabaseAsync` on next launch **before** any new login/open is permitted. User never enters an ambiguous "half-logged-in" state.

---

## 5. Offline Failed/Conflicted Item Preservation, Retry & Delta Sync Strategy

### Preserving Failed / Conflicted Operations
- Local `appointments` row statuses:
  - `sync_status`: `'synced' | 'pending_sync' | 'failed'`
  - Domain `status`: `'PENDING_LOCAL'` while draft (`sync_status !== 'synced'`); updated to authoritative server `status` (`'PENDING'`, `'CONFIRMED'`, etc.) **only** after `POST /appointments` succeeds (`201` created or idempotent replay).
- When `sync_queue` hits an error:
  - **Transient (`Network`, `408`, `5xx`, `429`):** Schedule `next_retry_at` via `5s -> 15s -> 45s` (`retryCount < 3`, honoring server `retryAfterSeconds` if greater). Keep `sync_status = 'pending_sync'`. After 3 exhausted attempts, transition queue + record `sync_status = 'failed'` with `last_error`.
  - **Conflict (`409 CONFLICT` — e.g. slot already booked while offline):** Never auto-delete and never mark confirmed. Immediately mark `sync_queue.status = 'failed'` and `appointments.sync_status = 'failed'` with explicit `local_error = error.message`.
  - **Auth Expired (`401`):** Pause queue (keep `status = 'pending'`), attempt single-flight refresh; if refresh fails, prompt user to re-authenticate while preserving local pending/failed drafts until explicit discard or logout.
- **User Resolution UI Controls on Failed Draft Cards:**
  1. **Retry Now:** Resets `retry_count = 0`, `status = 'pending'`, updates local `sync_status = 'pending_sync'`, triggers `syncEngine.flush()`.
  2. **Choose Another Slot (for `409` conflicts):** Opens booking form pre-populated with original `doctorId` + `reason`, letting user pick an updated available slot and retiring the conflicted draft once saved cleanly.
  3. **Discard Draft:** Requires confirmation dialog; atomically deletes both the local draft row and its `sync_queue` entry.

### Complete Multi-Page Notification Delta Sync & Duplicate Safety
- **`notificationSync` (`GET /notifications?since=...&limit=50`):**
  1. First flush any pending notification `sync_queue` items (`mark_read` / `mark_unread`) so server reflects the user's latest offline toggles. (Coalesced toggles always write a fresh `operation_id` when replacing an unstarted `'pending'` item so backend `IdempotencyService` never sees mismatched path hashes.)
  2. Loop **every page**:
     ```ts
     let cursor: string | undefined;
     let pages = 0;
     const fetched: SanitizedNotificationView[] = [];
     do {
       const page = await api.listNotifications({ since: lastSyncedCreatedAt, limit: 50, cursor });
       fetched.push(...page.items);
       cursor = page.nextCursor;
       pages += 1;
     } while (page.hasMore && cursor && pages < 20);
     ```
  3. Upsert all `fetched` records inside one SQLite transaction (`INSERT ... ON CONFLICT(notification_id) DO UPDATE`) **skipping overwrite** on any row whose `notification_id` still has a `'pending'` or `'failed'` `sync_queue` entry (`WHERE sync_status = 'synced'`).
  4. Advance `notification_meta.last_synced_created_at` to `max(createdAt)` across received items and apply authoritative `unreadCount` **only** when zero notification mutations remain `'pending'`/`'failed'` in `sync_queue` (or recompute locally from SQLite unread rows + pending delta).

---

## 6. Staged Implementation Plan & File-Level Changes (Begins After Web W4)

### Stage M1 — Expo SDK 58 Packages, Encrypted DB Config, Secure Session & API Client
- Install SDK 58 packages (`npx expo install expo-sqlite expo-secure-store @react-native-community/netinfo expo-crypto` + `npx expo install jest-expo jest --dev` + `@testing-library/react-native @types/jest`, verify with `npx expo install --fix` and `npx expo-doctor`).
- `app.json` — add `android.package` & `["expo-sqlite", { "useSQLCipher": true }]`.
- `.env.example`, `src/constants/env.ts`, `src/types/api.ts`.
- `src/services/auth/secureSession.ts` — `expo-secure-store` tokens + DB key management, single-flight refresh, fail-closed sequential logout orchestrator.
- `src/services/api/apiClient.ts` — `12s` timeout, Bearer + `Idempotency-Key` headers, single-retry `401` refresh, offline/conflict error classifier.

### Stage M2 — Encrypted SQLite Client, Migrations & Read-Cache Repositories (Implemented Locally)
- `src/database/client.ts` — Single-flight SQLCipher open (`PRAGMA key = "x'...'"`, fail-closed `PRAGMA cipher_version` verification, decryption probe, WAL/FK mode, `withExclusiveTransaction`, `wipeAndDeleteDatabase`).
- `src/database/migrations.ts` — Schema v1 (`cached_profiles`, `doctors_cache`, `doctor_slots_cache`, `appointments_cache`, `prescriptions_cache`, `notifications_cache`, `sync_metadata`) tracked via `schema_migrations`.
- `src/database/accessControl.ts` — Derives actor strictly from authoritative `/me` profile, rejects `ADMIN` (`ADMIN_WEB_ONLY`), unapproved doctors, suspended users, and purges foreign-account caches on account switch.
- `src/database/profileRepository.ts`, `doctorsRepository.ts`, `appointmentsRepository.ts`, `prescriptionsRepository.ts`, `notificationsRepository.ts`, `syncMetadataRepository.ts`, `index.ts` — Parameterized, transaction-safe, role-isolated repositories (offline mutation queue deferred to Stage M3).
- `tests/unit/m2EncryptedDatabase.test.ts` — Deterministic unit suite (using `node:sqlite` + mocked SQLCipher PRAGMA hooks; native SQLCipher disk encryption requires Android/iOS native verification).

### Stage M3 — Sync Engine, OTP Auth & Offline Appointments / Role UI
- `src/services/sync/syncEngine.ts` — single-flight mutex, `NetInfo` + `AppState` listeners, bounded retries (`5s -> 15s -> 45s`), `409` slot-conflict preservation, sync progress observable state.
- `src/features/auth/*`, `src/app/(auth)/login.tsx`, `src/app/(auth)/register.tsx` — OTP sign-in/register + 60s cooldown + `ADMIN` web redirect banner.
- `src/app/_layout.tsx`, `src/app/(tabs)/_layout.tsx`, `src/components/app-tabs.tsx` — protected role tabs (`Home`, `Appointments`, `Inbox`, `Profile`).
- `src/app/(tabs)/index.tsx`, `src/app/(tabs)/appointments.tsx`, `src/app/(tabs)/profile.tsx` — offline cached doctors/appointments/prescriptions, offline booking request composer (`Pending Sync` badge), failed draft Retry / Choose New Slot / Discard controls, manual `"Sync Now"`, and fail-closed Sign Out button.

### Stage M4 — Authenticated WebSocket, Complete Delta Sync, Notification Inbox & Tests
- `src/services/realtime/wsClient.ts` — single-use ticket exchange (`POST /realtime/ws-ticket`), `AppState` background close / foreground reconnect, jittered backoff, heartbeat `ping`/`pong`, `25s` foreground polling fallback, full multi-page delta sync loop.
- `src/features/notifications/*` & `src/app/(tabs)/notifications.tsx` — Inbox UI, unread badge, offline read/unread toggle (`pending_sync` pill), `"Mark all read"` (online guard / explicit feedback), connection pill.
- `tests/unit/encryptedDbAndLogout.test.ts` — fail-closed `PRAGMA cipher_version` check when unencrypted, sequential SQLite + `SecureStore` wipe + DB delete, fail-closed lock on wipe error.
- `tests/unit/notificationSyncAndRepo.test.ts` — **multi-page `since` delta sync loop (`hasMore: true`)**, duplicate suppression (`WS` + REST), toggle coalescing with fresh `operation_id`, guarded merge preserving `pending_sync`.
- `tests/unit/offlineAppointmentsSyncEngine.test.ts` — cold-start `'syncing' -> 'pending'`, `"PENDING_LOCAL"` draft never marked `"CONFIRMED"`, bounded `5s -> 15s -> 45s` retries, `409` slot conflict preservation + Retry/Discard flows, `Idempotency-Key` replay handling.
- `tests/unit/authAndWsClient.test.ts` — `AppState` WS teardown/reconnect, `401` single-flight refresh, `ADMIN` redirect banner.
- `.agents/history/phase2_mobile_notifications.md`.

---

## 7. Proposed Commit Breakdown (`doctor-appointment-mobile` — After Web W4 & Package Approval)

1. `chore(mobile): configure Expo 58 encrypted SQLite, SecureStore, NetInfo, and test dependencies` *(Stage M1 config/packages)*
2. `feat(mobile): add SecureStore OTP session, fail-closed SQLCipher DB client, and repositories` *(Stages M1–M2)*
3. `feat(mobile): add persistent sync_queue engine, offline booking, conflict UI, and fail-closed logout` *(Stage M3)*
4. `feat(mobile): add WebSocket ticket client, full delta sync, and Notification Inbox UI` *(Stage M4)*
5. `test(mobile): add SQLCipher, sync conflict/retry, multi-page delta sync, and logout cleanup tests` *(Stage M4)*
