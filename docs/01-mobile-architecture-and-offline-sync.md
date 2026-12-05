# Phase 1 — Mobile Architecture, Offline Storage & Sync Design

## 1. Mobile Technology & Navigation Strategy

- **Framework:** React Native `0.88.1` + Expo `~58.1.1`
- **Navigation:** **Expo Router (`src/app/`)** — already configured in `package.json` (`"main": "expo-router/entry"`) and `app.json` (`"typedRoutes": true`). We will keep Expo Router exclusively and not mix React Navigation stacks manually.
- **Role Scope (Approved):** Mobile primarily supports **`PATIENT`** (`User`) and **`DOCTOR`** (`Other`) workflows. The **`ADMIN`** dashboard (charts + audit logs) remains Web-focused, and `ADMIN` login/access on mobile redirects or informs accordingly.
- **Shared Backend Location (Approved Option B):** Shared `/backend`, `/infra`, and solution `/tests` reside in `doctor-appointment-web`, while `doctor-appointment-mobile` remains an independent repository.
- **Folder Layout:** Align `src/app/` with route groups `(auth)`, `(patient)`, `(doctor)` and feature modules in `src/features/`, local database repositories in `src/database/`, and sync engine in `src/services/sync/`.

---

## 2. Local Persistence Evaluation (Offline-First Requirement)

Requirement: Users must view previously fetched data while offline, create new supported records offline, survive app restarts, and auto-sync when connectivity returns.

| Storage Option | Pros | Cons | Verdict |
| :--- | :--- | :--- | :--- |
| **`expo-sqlite` (Recommended)** | Official Expo SDK 58 module; ACID transactions; structured SQL tables for cached doctors/appointments/prescriptions/notifications + durable `sync_queue` outbox; easy querying/filtering/pagination offline; works cleanly in Expo & Android APK. | Requires thin repository/migration layer. | **Select** for domain cache + outbox queue. |
| **`AsyncStorage`** | Built-in key-value store. | No transactions, poor query/filter performance for 1,000+ records, unsafe for structured queue recovery, unencrypted. | **Reject** for domain DB & tokens. |
| **WatermelonDB** | Reactive ORM over SQLite. | Extra native/Babel setup complexity with React Compiler & Expo SDK 58; overkill for assignment scope. | **Reject** to keep build clean & reliable. |
| **`expo-secure-store`** | Hardware-backed Keystore/Keychain encryption on Android/iOS. | Small size limit; key-value only. | **Select** strictly for Cognito `AccessToken` / `RefreshToken`. |

### Required Additional Expo Packages (To Be Installed via `npx expo install` in Phase 4)
- `expo-sqlite` (offline cache + sync queue)
- `expo-secure-store` (secure token storage)
- `@react-native-community/netinfo` (connectivity detection & auto-sync trigger)
- `expo-document-picker` / `expo-image-picker` (PDF/JPG/PNG report selection)
- `expo-crypto` (UUID generation for `operationId` / idempotency keys)

---

## 3. Offline Capabilities & Safety Boundaries

| Action | Allowed Offline? | Behavior & Policy |
| :--- | :--- | :--- |
| **View doctors, cached slots, own appointments, prescriptions, notifications** | **Yes** | Served from `expo-sqlite` local cache with last-synced timestamp badge. |
| **Create appointment request** | **Yes** | Saved locally with `syncStatus = "pending_sync"` (`localId` + `operationId`), added to `sync_queue`. **Never displayed as "Confirmed" while offline** — labeled `"Pending Sync"`. |
| **Doctor confirm/reject appointment or add prescription** | **Optional / Queued if authorized** | If offline, queued with `operationId` and conflict check against server `version`/`updatedAt` on sync. |
| **Payments (Razorpay Test Mode)** | **NO (Blocked Offline)** | Requires live connectivity. UI disables payment CTA offline with clear explanation ("Internet required for payment verification"). |
| **Medical Report Upload (S3)** | **NO (or deferred draft metadata only)** | Pre-signed S3 upload requires active connectivity; large medical files should not be duplicated into unencrypted shared storage. |
| **Viewing Sensitive Reports Offline** | **Restricted** | Do NOT store decrypted reports in shared/public Downloads folders. Only view via short-lived pre-signed URLs while online (or strictly app-sandboxed temporary cache cleared on logout). |

---

## 4. Durable Sync Queue Schema & Conflict Resolution

### Local `sync_queue` Table
```sql
CREATE TABLE IF NOT EXISTS sync_queue (
  operation_id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL,       -- 'appointment' | 'prescription'
  entity_id TEXT NOT NULL,         -- local temporary ID or server ID
  action TEXT NOT NULL,            -- 'create' | 'update_status'
  payload_json TEXT NOT NULL,
  client_version INTEGER DEFAULT 0,
  created_at TEXT NOT NULL,
  retry_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  status TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'syncing' | 'synced' | 'failed'
  last_error TEXT
);
```

### Sync Lifecycle
1. **Trigger:** App launch recovery (reset any stale `'syncing'` rows back to `'pending'`), `NetInfo` transition to `isConnected && isInternetReachable`, or user tapping `"Sync Now"` / `"Retry"`.
2. **Idempotency:** Every queued mutation sends `Idempotency-Key: <operation_id>` to the Lambda backend. Backend checks `IDEMP#<userId>#<opId>` in DynamoDB so network timeouts/retries never create duplicate appointments.
3. **Bounded Backoff:** Exponential backoff (`5s -> 15s -> 45s`) up to `maxRetries = 3`; after 3 failures, item moves to `'failed'` with visible error and manual **Retry** / **Discard** buttons.
4. **Conflict Resolution:**
   - **Appointment Create:** If the selected slot was booked by someone else while offline, backend returns `409 Conflict` (`SLOT_UNAVAILABLE`). Mobile marks the local item as `'failed'` with a clear prompt for the user to pick another slot (never silently drops user data).
   - **Status Update:** Server `version` / `updatedAt` wins (`409 Conflict` refreshes local cache and notifies user).
5. **Logout Cleanup:** On logout, clear `expo-secure-store` tokens and wipe user-scoped SQLite tables so another user logging in on the same device never sees previous patient data.

---

## 5. Android APK Build Strategy

- Configure `eas.json` with a `preview` profile using `"android": { "buildType": "apk" }` so `eas build -p android --profile preview` outputs a directly installable `.apk` (not `.aab`).
- Verify Expo `app.json` Android package identifier (`com.cybernetics.doctorappointment`) and permissions before building.
