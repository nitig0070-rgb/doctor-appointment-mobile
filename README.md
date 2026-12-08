# Doctor Appointment + Report System — Mobile App (`doctor-appointment-mobile`)

React Native / Expo mobile client for the **Doctor Appointment + Report System**, built with Expo SDK 58 and TypeScript to integrate with the shared Cognito, API Gateway, Lambda, DynamoDB, Private S3, WebSocket, and Razorpay Test Mode backend in `doctor-appointment-web`.

> **Current Verification Scope:** TypeScript, ESLint, `expo-doctor`, and 8 mocked Jest test suites (`95/95` tests passed) were previously verified locally. An EAS release APK build is now available below and is signed; the live API Gateway endpoint is reachable. **Install/launch on an Android device or emulator is still unverified** because this host has no connected device and its configured emulator is missing its Android system image (see [Pending Setup & Verification](#pending-setup--verification)).

## Android APK

- [Open the EAS Android APK build](https://expo.dev/accounts/doctor-appointment-system-niti/projects/doctor-appointment-system/builds/1b7705e3-3266-4e66-9255-e87e1514cd89) (build profile: `preview`, package: `com.cybernetics.doctorappointment`, version `1.0.0`). The build page may require an Expo account to access the APK.
- The APK is configured with the live AWS API Gateway base URL for `ap-south-1`.
- Installation and app launch have not yet been verified on a device.

---

## Implemented Features

- **Cognito Email OTP Auth & Role Isolation (`src/features/auth/`, `src/services/auth/`):**
  - Registration (`POST /auth/register`, `confirm`, `resend` with 60s cooldown) and OTP login (`POST /auth/otp/request`, `POST /auth/otp/verify`), backed by live `GET /me` profile/role verification.
  - Tokens and the 256-bit SQLCipher database encryption key are persisted only in `expo-secure-store`.
  - Automatic single-flight refresh on HTTP `401` and fail-closed logout cleanup with persistent `WIPE_PENDING` recovery lock.
  - **Strict `ADMIN` Isolation:** Admin accounts are blocked from mobile portals (`ADMIN_WEB_ONLY` notice screen) and prevented from initializing or reading local clinical caches.
- **Role-Scoped Expo Router Navigation (`src/app/`):**
  - Patient tabs: Doctor Discovery (`Home`), `Appointments`, `Prescriptions`, `Inbox` (Notifications), and `Profile` (`Sync & Account`), plus stack routes `/doctor/[doctorId]` and `/appointment/[appointmentId]`.
  - Doctor tabs: Confirmed/Pending Patient Appointments (`Home`), `Appointments`, `Prescriptions`, `Inbox`, and `Profile`.
- **Prescriptions & Appointments (`src/features/appointments/`, `src/features/prescriptions/`, `src/features/doctors/`):**
  - Paginated approved doctor search/filter, slot availability viewing, online booking, and online cancellation/confirmation/rejection/completion by role.
  - Doctor prescription issuance and optimistic-concurrency versioned amendments (`expectedVersion`, unwrapping `{ prescription, replayed }`) with version history viewing.
- **Realtime Updates (`src/services/realtime/wsClient.ts`):**
  - Single-use ticket WebSocket connection (`POST /realtime/ws-ticket` -> `?ticket=...` only; JWTs are never placed in WebSocket query parameters).
  - App-background disconnect and foreground reconnect (`AppState`), bounded exponential backoff, `ping`/`pong` heartbeat, event deduplication, and `25s` delta polling fallback.

---

## Architecture & Technology Stack

- **Framework:** Expo SDK 58 (`~58.1.1`), React Native `0.88.1`, React `19.3.0`, Expo Router `~58.0.34`, TypeScript `~6.0.3`
- **Local Encrypted Storage & Connectivity:** `expo-sqlite ~58.0.18` (`useSQLCipher: true`), `expo-secure-store ~58.0.3`, `@react-native-community/netinfo 12.0.1`
- **Native Document Selection & File Transfer:** `expo-document-picker ~58.0.5`, `expo-file-system ~58.0.16`, `expo-web-browser ~58.1.0`
- **Payments:** `react-native-razorpay 3.0.0` + config plugin [`plugins/withRazorpayProguard.js`](./plugins/withRazorpayProguard.js)
- **Testing:** `jest ~30.5.2`, `jest-expo ~58.0.16`, `@testing-library/react-native ^14.1.1`

### Project Layout

```text
doctor-appointment-mobile/
├── app.json                     # Expo app config (useSQLCipher, ProGuard plugin, iOS queries)
├── eas.json                     # EAS build profiles (development, preview APK, production AAB)
├── plugins/                     # Custom Expo config plugins (Razorpay ProGuard rules)
├── src/
│   ├── app/                     # Expo Router route groups ((tabs), auth gates, detail stacks)
│   ├── components/ui/           # Shared mobile UI primitives
│   ├── constants/env.ts         # Fail-closed API Gateway & WebSocket URL validator
│   ├── context/                 # AppSessionContext (boot, sync, realtime, logout state)
│   ├── database/                # EncryptedDatabaseClient, schema v2 migrations, repos & sync_queue
│   ├── features/                # Auth, dashboard, booking, appointments, prescriptions, notifications
│   ├── services/
│   │   ├── api/                 # apiClient (AbortSignal/401 refresh), portalApi, mediaAndPayments
│   │   ├── auth/                # SecureSessionManager & authApi
│   │   ├── realtime/            # Ticket-authenticated MobileRealtimeClient
│   │   └── sync/                # OfflineSyncEngine outbox & bounded delta sync
│   └── types/                   # Shared backend DTOs & Razorpay module declarations
└── tests/unit/                  # Mocked M1–M5, Razorpay Checkout & Native Document Picker suites
```

---

## Prerequisites & Local Setup

1. **Prerequisites:**
   - Node.js 20+ (verified locally with Node.js v24) and npm
   - Access to a running `doctor-appointment-web` backend API (local dev server or deployed AWS API Gateway / WebSocket URL — *deployed production URLs are pending*)
   - For native Android builds (`eas build` or `expo prebuild`): EAS CLI login or JDK 17/21 + Android SDK (`ANDROID_HOME`)
2. **Install Dependencies:**
   ```bash
   cd doctor-appointment-mobile
   npm install
   ```
3. **Configure Environment:**
   Copy `.env.example` to `.env.local` and supply your non-secret public backend URLs (placeholders only in `.env.example`).
4. **Run Development Server:**
   ```bash
   npm start
   ```
   Platform targets: `npm run android`, `npm run ios`, `npm run web` (Expo Go does not bundle custom native SQLCipher/Razorpay code cleanly; use a development build or EAS preview APK for full native feature verification).

---

## Environment Variables (Placeholders Only)

[`src/constants/env.ts`](./src/constants/env.ts) strictly validates public endpoint variables at runtime:

| Variable | Required | Allowed Format | Purpose |
|---|---|---|---|
| `EXPO_PUBLIC_API_BASE_URL` | Yes | `https://...` (or `http://localhost`, `http://127.0.0.1`, `http://[::1]`, `http://10.0.2.2` for local dev only) | Backend REST API Gateway / dev URL |
| `EXPO_PUBLIC_WS_ENDPOINT` | Optional | `wss://...` (or `ws://` on local dev hosts only) | Backend realtime WebSocket URL |

Example `.env.local` (placeholders):

```env
# Local development placeholders (Android emulator host loopback uses 10.0.2.2)
EXPO_PUBLIC_API_BASE_URL=http://localhost:3001
EXPO_PUBLIC_WS_ENDPOINT=ws://localhost:4001

# Staging / deployed AWS placeholders (HTTPS / WSS required; production URLs pending deployment)
# EXPO_PUBLIC_API_BASE_URL=https://<api-gateway-id>.execute-api.<aws-region>.amazonaws.com/<stage>
# EXPO_PUBLIC_WS_ENDPOINT=wss://<ws-gateway-id>.execute-api.<aws-region>.amazonaws.com/<stage>
```

**Security Rule:** Never embed AWS credentials, Cognito client secrets, S3 signing secrets, or Razorpay secret keys in `.env*`, `app.json`, or `EXPO_PUBLIC_*`. Keep `.env*.local` ignored in Git.

---

## Testing & Quality Commands

```bash
npm run typecheck             # TypeScript check (tsc --noEmit)
npm test                      # Full Jest test suite
npm test -- --coverage        # Jest suite with coverage report (output in coverage/, gitignored)
npm run lint                  # Expo ESLint checks
npx expo-doctor               # Expo dependency & config diagnostics
```

### Latest Local Verification (Mocked Test Layer)

- **Jest (`npm test -- --coverage`):** **8/8 suites passed, 95/95 tests passed** (`m1AuthAndApi`, `m2EncryptedDatabase`, `m3OfflineSyncEngine`, `m4UiWorkflowsAndRealtime`, `m5E2eAndSecurity`, `razorpayCheckoutIntegration`, `nativeDocumentPickerReports`, `nativeDocumentPickerUi`)
- **Measured Coverage:** **80.5% statements**, **82.09% lines**, `73.73%` branches, `79.22%` functions
- **Static Checks:** `tsc --noEmit` exit `0`; `npx expo lint` `0` errors / `0` warnings; `npx expo-doctor` `20/20` checks passed; `git diff --check` exit `0`

> **Test Boundary:** All Jest suites run with mocked `expo-sqlite` PRAGMAs (`node:sqlite` driver), `expo-document-picker`, `expo-file-system`, `expo-web-browser`, `react-native-razorpay`, and simulated backend HTTP/S3/WebSocket handlers.

---

## Core Security & Sync Subsystems

### 1. SQLCipher Local Cache (`src/database/client.ts`, `migrations.ts`)
- Opens `doctor_appointment_secure.db` and immediately runs `PRAGMA key` using a 256-bit key stored in `expo-secure-store`, followed by a fail-closed `PRAGMA cipher_version` check (refuses plaintext fallback).
- Serializes all writes in `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` transactions on the keyed connection (`CURRENT_SCHEMA_VERSION = 2`).
- All cache rows are scoped by `owner_user_id`; fail-closed logout and cross-account switches clear rows, close the handle, delete database files, and lock database access under `WIPE_PENDING` if cleanup is incomplete.

### 2. Offline Sync (`src/database/syncQueueRepository.ts`, `src/services/sync/syncEngine.ts`)
- Previously cached doctors, slots, appointments, prescriptions, and notifications remain readable offline.
- Only allowed offline mutations queue in `sync_queue`: Patient booking drafts (`CREATE_APPOINTMENT` stored as `PENDING_LOCAL` / `pending_sync`, never falsely shown as `CONFIRMED`) and notification read/unread/mark-all toggles (`Idempotency-Key` protected).
- Revalidates live `GET /me` ownership before each item and between bounded `POST /notifications/read-all` batches (`hasMore`, `MAX_MARK_ALL_READ_BATCHES = 10`).
- Retries transient errors with bounded exponential backoff (`5s -> 15s -> 45s`, max 3 attempts) and preserves `409 CONFLICT` booking drafts for **Retry**, **Choose Another Slot**, or **Discard** controls.
- Report transfers, Razorpay payments, and Doctor status/prescription mutations are strictly online-only and blocked from `sync_queue`.

### 3. Private S3 Document Picker & Uploads (`src/services/api/mediaAndPayments.ts`, `AppointmentDetailScreen.tsx`)
- Supports native Android/iOS selection via `expo-document-picker` (`copyToCacheDirectory: true`) and Web `<input type="file">`.
- Validates sanitized filename (max 180 chars, unsafe patterns blocked), extension-to-MIME consistency (allowing Android `application/octet-stream` when extension and magic signature agree), `1 byte .. 5 MB` size limit (`File.size` pre-checked before byte read), and 16-byte magic-byte signature (`%PDF-`, JPEG `FF D8 FF`, PNG `89 50 4E 47 0D 0A 1A 0A`) with `FileHandle.close()` guaranteed in `finally`.
- Displays selected filename and formatted size preview before upload; streams binary `PUT` directly to private S3 via `File.createUploadTask(..., UploadType.BINARY_CONTENT)` on native (checking 2xx HTTP status explicitly) or `XMLHttpRequest` progress on Web.
- Preserves confirmation-only retry (`pendingConfirmReportId` -> **Retry Confirmation**) if S3 `PUT` succeeded and `/confirm` failed transiently, while never entering confirmation retry on failed/aborted `PUT`s.
- Protects upload lifecycle with `ActiveUploadAttempt` token/controller/scope ownership guards, `AbortSignal` propagation into `/upload-url` and `/confirm` requests, and single-flight `WeakMap` temporary cache cleanup so stale cancelled/logged-out tasks cannot clear newer uploads or UI state.
- Authorized downloads open ephemeral pre-signed GET URLs via `expo-web-browser` without caching report files or signed URLs in SQLite or public storage.

### 4. Razorpay Test Mode Checkout (`src/services/api/mediaAndPayments.ts`, `plugins/withRazorpayProguard.js`)
- Online-only flow (`POST /payments/order` -> native `RazorpayCheckout.open` with backend `keyId`, `order_id`, and immutable `amountPaise` -> session/user revalidation -> callback dedupe -> `POST /payments/verify`).
- Never confirms payment `"PAID"` from client SDK success alone; timeouts (`CHECKOUT_TIMEOUT` / Android code `2` network errors), cancellations, `409`, and transient verification failures reconcile safely against backend `/payments` (`Reconcile Payment Status` / `AppState` & reconnect listeners) rather than falsely marking attempts `FAILED`.

---

## Pending Setup & Verification

The following items remain **pending** outside local code & mocked Jest tests:
1. **On-Device Runtime Verification:** Install and launch the APK on a physical Android device or a working emulator. Verify native SQLCipher, document picker, S3 upload, Razorpay checkout, and offline sync behavior on-device.
2. **Public APK Distribution:** The EAS build page is an internal distribution link and may require an Expo account; a public Google Drive download link has not been created.
3. **Production Store Release:** The existing `production` EAS profile builds an Android App Bundle (`.aab`); Play Store release/sign-off remains separate from the preview APK linked above.
