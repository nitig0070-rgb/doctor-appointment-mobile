# Phase 3 Mobile M5 — End-to-End Verification, Security Audit & Android APK Readiness

## Overview

Stage M5 verified end-to-end integration across Stages M1–M4 (`Auth` -> `SQLCipher Cache` -> `Offline Sync Queue` -> `Expo Router Screens` -> `Reports/Prescriptions/Notifications/WebSocket/Razorpay Test Mode`), validated secret/transport hygiene, and added `eas.json` for reproducible Android APK generation.

## Deliverables Added / Updated

- [m5E2eAndSecurity.test.tsx](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/tests/unit/m5E2eAndSecurity.test.tsx): Integrated end-to-end suite exercising real M1–M4 modules against a stateful backend contract router enforcing `doctor-appointment-web/backend` routes, RBAC, Zod bounds, idempotency, conflict/retry rules, S3 pre-signed report flow, prescription create/amend (`{ prescription, replayed }` envelope), ticket-authenticated WS (`?ticket=` only), bounded `hasMore` `POST /notifications/read-all` (`{ updatedCount, unreadCount, hasMore }`), Razorpay Test Mode order/fail/verify, cold-start `WIPE_PENDING` recovery, cross-user account-switch isolation, `ADMIN` web-only lockout, and non-local `HTTPS`/`WSS` validation.
- [eas.json](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/eas.json): Added `development`, `preview` (`"android": { "buildType": "apk" }`), and `production` (`"android": { "buildType": "app-bundle" }`) Expo build profiles.
- [02-increment9b-mobile-integration-plan.md](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/docs/02-increment9b-mobile-integration-plan.md): Updated status to reflect M1–M2 commits and M3–M5 local implementation and verification outcomes.

### Post-Audit Contract & Razorpay Checkout Fixes Applied
1. **Prescription mutation envelope (`src/types/api.ts`, `src/services/api/portalApi.ts`, `src/features/appointments/AppointmentDetailScreen.tsx`):** Added `PrescriptionMutationResponse` (`{ prescription: PrescriptionView; replayed: boolean }`), updated `createPrescription` and `amendPrescription` return contracts to match `prescriptionService.ts`, and unwrapped `saved.prescription` cleanly in `AppointmentDetailScreen`.
2. **Mark-all-notifications read (`src/types/api.ts`, `src/services/sync/syncEngine.ts`):** Updated `MarkAllNotificationsReadResponse` to `{ updatedCount: number; unreadCount: number; hasMore: boolean }` matching `notificationService.ts` and updated `OfflineSyncEngine` (`syncMarkAllNotificationsReadBatches`) to drain `hasMore: true` batches up to `MAX_MARK_ALL_READ_BATCHES = 10` with per-batch `/me` + owner revalidation, zero-progress infinite-loop prevention, retry/fail preservation, and gating `'synced'` status strictly on `hasMore === false`.
3. **COE Section 7 Native Razorpay Checkout (`react-native-razorpay@3.0.0`, `plugins/withRazorpayProguard.js`, `app.json`, `src/services/api/mediaAndPayments.ts`, `src/features/appointments/AppointmentDetailScreen.tsx`):** Replaced manual Payment ID/signature entry with official native `RazorpayCheckout.open` integration (`executeNativeRazorpayCheckoutFlow`), single-flight double-tap protection, duplicate callback dedupe, session/account-switch guard, `AppState` reconciliation, and Jest integration coverage ([razorpayCheckoutIntegration.test.tsx](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/tests/unit/razorpayCheckoutIntegration.test.tsx)). Native device `CheckoutActivity` testing remains pending host Android SDK/JDK 17–21 or EAS Build execution.

## Native Android SQLCipher & APK Readiness Status

### Verified Configuration & Assets
- `app.json` configures `android.package = "com.cybernetics.doctorappointment"`, `["expo-sqlite", { "useSQLCipher": true }]`, and `expo-secure-store`.
- All 6 icon and splash image paths under `assets/images/` exist on disk.
- `.env.example` defines only `EXPO_PUBLIC_API_BASE_URL` and `EXPO_PUBLIC_WS_ENDPOINT` (no AWS/Cognito/S3/Razorpay secrets).
- `eas.json` provides a reproducible `preview` APK profile (`android.buildType: "apk"`).

### Local APK & Device Testing Blocker (Verified Environment Check)
- Local environment inspection found JDK 25 (`C:\Program Files\Amazon Corretto\jdk25.0.2_10\bin\java.exe`), with **no** `ANDROID_HOME` / `ANDROID_SDK_ROOT` SDK directory, **no** `%LOCALAPPDATA%\Android\Sdk`, and **no** `adb`, `gradle`, or `eas` CLI installed.
- Accordingly, **no Android `.apk` binary was generated and no physical Android device or emulator SQLCipher runtime check was executed** in this workspace. Unit tests validate PRAGMA order, fail-closed cipher gating, migrations, transactions, and wipe flows using an injectable `node:sqlite` driver.

### Reproducible APK & Native SQLCipher Verification Commands

#### Option A — Cloud / Local EAS APK Build (Recommended)
```bash
npm install -g eas-cli
eas login
cd doctor-appointment-mobile
npx eas-cli build --platform android --profile preview
```

#### Option B — Local Gradle Release APK (Requires Android SDK + JDK 17/21)
```bash
cd doctor-appointment-mobile
npx expo prebuild --platform android
cd android
./gradlew assembleRelease
```

Once installed on an Android device or emulator (`adb install ...`), sign in as Patient/Doctor, confirm `PRAGMA cipher_version` unlocks cleanly, create an offline appointment draft, force-close the app, confirm local SQLite bytes on `/data/data/com.cybernetics.doctorappointment/databases/doctor_appointment_secure.db` are unreadable without the Android Keystore key, restore connectivity to watch automatic sync, and verify fail-closed sign-out deletes `.db`, `-wal`, `-shm`, and Keystore entries.

## Viva Preparation Q&A

1. **Why use `useSQLCipher: true` + `PRAGMA cipher_version` instead of plain `expo-sqlite` or `AsyncStorage`?**  
   Plain SQLite and `AsyncStorage` store medical appointments, prescriptions, and clinical notes in cleartext on app storage. Enabling `useSQLCipher: true` compiles AES-256 native SQLCipher, stores a 256-bit key in hardware-backed `expo-secure-store`, and `EncryptedDatabaseClient` fails closed if `PRAGMA cipher_version` returns empty (blocking unencrypted persistence inside Expo Go).
2. **How are offline booking conflicts prevented from misrepresenting confirmation?**  
   Offline patient requests are saved with `status = "PENDING_LOCAL"` and `sync_status = "pending_sync"`, visually badged `"Pending Sync (Offline Draft)"`. Only after `POST /appointments` succeeds (with `Idempotency-Key`) does the server's `PENDING` / `CONFIRMED` status replace the draft; a `409 CONFLICT` leaves the draft in `"failed"` state with **Retry**, **Choose Another Slot**, and **Discard** controls.
3. **Why are Razorpay payments, S3 uploads/downloads, and Doctor clinical actions online-only?**  
   Payments require live Razorpay order/HMAC signature checks, reports use short-lived private S3 pre-signed URLs without caching unencrypted files on disk, and Doctor status transitions (`/appointments/:id/status`) mutate multi-party clinical state that must not execute against stale offline assumptions.
4. **How is WebSocket authentication secured on mobile?**  
   `MobileRealtimeClient` exchanges Bearer auth for a single-use short-lived ticket via `POST /realtime/ws-ticket` and connects with `?ticket=<ticket>` only—Cognito JWTs are never placed in WebSocket URLs or query strings—while closing sockets on background (`AppState`) and logout, deduplicating event IDs, and falling back to 25s delta polling when disconnected.
