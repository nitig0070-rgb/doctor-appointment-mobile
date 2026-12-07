# Native Document Picker Integration Plan — `doctor-appointment-mobile`

**Status:** Implemented, Security-Hardened & Jest-Verified (Mocked Expo Modules) — Native Android/Device Validation Pending  
**Assignment:** Cybernetics Software Pvt. Ltd. — Doctor Appointment + Report System (COE Medical Report Upload)  
**Stack Inspected:** `Expo ~58.1.1`, `React Native 0.88.1`, `React 19.3.0`, `Expo Router ~58.0.34`, `TypeScript ~6.0.3`  
**Backend Reference (Read-Only):** `doctor-appointment-web/backend/src/handlers/reportRoutes.ts`, `reportService.ts`, `security/sanitize.ts`

---

## 1. Current Implementation Analysis

### 1.1 Why Native File Selection Currently Fails
- In [AppointmentDetailScreen.tsx](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/src/features/appointments/AppointmentDetailScreen.tsx#L403-L459), `handleUploadReport` checks:
  1. `pickFileOverride` (test hook used by unit/E2E suites).
  2. `Platform.OS === "web" && typeof document !== "undefined"` (HTML `<input type="file" accept=".pdf,image/jpeg,image/png">`).
  3. On `android` / `ios`, the fallback `else` branch throws:
     `"Native file picker requires expo-document-picker approval/installation before selecting files on Android/iOS."`
- `expo-document-picker` is currently absent from [package.json](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/package.json).

### 1.2 Existing Online-Only 3-Step Private S3 Upload & Download Flow
Verified across [mediaAndPayments.ts](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/src/services/api/mediaAndPayments.ts#L146-L209), [portalApi.ts](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/src/services/api/portalApi.ts#L99-L138), [reportRoutes.ts](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-web/backend/src/handlers/reportRoutes.ts), and [reportService.ts](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-web/backend/src/services/reportService.ts):

1. **Request Upload URL (`POST /appointments/:apptId/reports/upload-url`):**
   - Patient-only (`requireRole(caller, ["PATIENT"])`), appointment owner check, blocks `REJECTED`/`CANCELLED` appointments (`409`).
   - Backend validates `fileName` (XSS/SQLi probe guard, max 180 chars after path-separator scrubbing), extension (`.pdf`, `.jpg`, `.jpeg`, `.png`) matching `contentType` (`application/pdf`, `image/jpeg`, `image/png`), `sizeBytes` (`1 .. 5 * 1024 * 1024`), and rate limit (`20/min`).
   - Issues a 300-second pre-signed S3 PUT URL for `staging/reports/:apptId/:reportId.:ext` and required headers (e.g., `x-amz-server-side-encryption`).
2. **Direct Private S3 PUT:**
   - Client uploads bytes directly to `presigned.uploadUrl` with `...presigned.requiredHeaders` and exact `Content-Type` matching `validated.contentType`.
3. **Backend Confirmation (`POST /appointments/:apptId/reports/:reportId/confirm`):**
   - Acquires 30s lease, inspects S3 object size (`1 .. 5 MiB`), reads the first 16 bytes (`detectFileMagicMime` in `sanitize.ts`: `%PDF-` for PDF, `FF D8 FF` for JPEG, `89 50 4E 47 0D 0A 1A 0A` for PNG), promotes to `validated/reports/:apptId/:reportId.:ext`, deletes staging copy, emits `REPORT_CONFIRMED`, and supports idempotent repeat calls (`ALREADY_CONFIRMED`).
4. **Authorized Ephemeral Download (`GET /appointments/:apptId/reports/:reportId/download-url`):**
   - `openAuthorizedReportDownloadOnline` fetches a 120s signed GET URL and opens it via `expo-web-browser` (`openBrowserAsync`) without storing raw report files or signed URLs in SQLite, `SecureStore`, or `AsyncStorage`.

### 1.3 Gaps Found in Current Client Handling
- No native file picker implementation on Android/iOS.
- No client-side extension vs MIME consistency check or 16-byte magic-header check before calling `/reports/upload-url` (`validateReportSelection` currently checks filename length, MIME set, and declared size only).
- `handleUploadReport` selects and immediately uploads with no preview/confirmation card, no file name/size preview, no cancel selection action, no upload progress state, no dedicated retry state on recoverable `/confirm` or S3 failures, no post-`await` session/user/appointment revalidation, no unmount/account-switch cleanup, and no single-flight `uploadLockRef`.
- For Web `<input type="file">`, cancelling the browser dialog resolves `Promise<null>` only if `onchange` fires (cancel in some browsers leaves `actionBusy` clean only if handled on blur/selection cleanly or using preview-first flow).

---

## 2. Expo SDK 58 Compatibility & Package Evaluation

Inspected directly from installed `node_modules/expo/bundledNativeModules.json` (`expo@58.1.1`) and official Expo SDK documentation (`docs.expo.dev`):

| Package | SDK 58 Aligned Version (`bundledNativeModules.json`) | Role | Status in `package.json` |
| :--- | :--- | :--- | :--- |
| **`expo-document-picker`** | **`~58.0.5`** | Native Android (`ACTION_OPEN_DOCUMENT`) / iOS (`UIDocumentPickerViewController`) & Web document selector (`getDocumentAsync`) | **Not installed (Approval required)** |
| **`expo-file-system`** | **`~58.0.16`** | Native `File` / `FileHandle` size check before reading, 16-byte magic-header read (`readBytes(16)`), cache cleanup (`delete()`), and `expo-file-system/legacy` `createUploadTask` streaming PUT + progress | **Not installed (Approval required)** |

*(Note: `expo/fetch` is already bundled inside installed `expo@58.1.1`, verified via `node_modules/expo/fetch.d.ts`.)*

### Key Expo SDK 58 Verification Details
1. **Permissions & Platform Support:**
   - `expo-document-picker` uses system document picker intents/view controllers on **Android and iOS**; **no runtime storage/media permissions (`READ_EXTERNAL_STORAGE` / `READ_MEDIA_*`) are needed on Android or iOS**.
   - **Prebuild & EAS Build:** Fully autolinked with `npx expo prebuild` and `eas.json` (`preview` APK / `development` build) alongside existing `expo-sqlite` (`useSQLCipher: true`) and `react-native-razorpay@3.0.0` (`./plugins/withRazorpayProguard`).
   - **Config Plugin (`app.json`):** Optional; `"expo-document-picker"` plugin is only needed if iOS iCloud storage entitlements (`usesIcloudStorage: true`, `iCloudContainerEnvironment`) are enabled. Android APK and local device Files/Drive access work without modifying `app.json`.
2. **Android Content URI & Memory Safety:**
   - Calling `DocumentPicker.getDocumentAsync({ type: ["application/pdf", "image/jpeg", "image/png"], multiple: false, copyToCacheDirectory: true })` copies the selected document from `content://` into the app-private cache directory (`file://`) so `expo-file-system` has immediate read access.
   - To avoid loading oversized files into JavaScript memory:
     1. Reject immediately if `asset.size` exceeds `5 * 1024 * 1024` bytes.
     2. Wrap the local `file://` URI in SDK 58 `new File(asset.uri)` (`expo-file-system`), verify `file.exists && file.size > 0 && file.size <= 5 * 1024 * 1024` **before reading any bytes** (0 heap allocation for e.g. a 100 MB spoofed `.pdf`).
     3. Open read-only `FileHandle` via `file.open()`, read only the first **16 bytes** (`handle.readBytes(16)`), and close immediately in `finally`.
     4. Stream the upload natively using `FileSystemLegacy.createUploadTask(presigned.uploadUrl, asset.uri, { httpMethod: "PUT", uploadType: FileSystemLegacy.FileSystemUploadType.BINARY_CONTENT, headers: { ...presigned.requiredHeaders, "Content-Type": validated.contentType } }, onProgress)` (from `expo-file-system/legacy`, the documented SDK 54–58 compatibility entry point for streaming binary PUTs with progress callbacks), **never** converting the file to base64 or duplicate JS `Uint8Array` buffers.
   - Delete the temporary cached `file://` copy via `file.delete()` in cleanup handlers on upload completion, user cancellation, validation failure, logout, account switch, or unmount.

---

## 3. Proposed Architecture & Sequence

### 3.1 Proposed Flow
1. **Select Report (`Select Report` button):**
   - Guard: Patient role only (`isPatient`), online connectivity required, single-flight picker/upload lock (`uploadLockRef`), revalidates active caller session (`assertActivePatientSession`).
   - Invokes injected `pickFileOverride` (tests), native `DocumentPicker.getDocumentAsync(...)`, or Web `<input type="file">` -> normalizes into `SelectedReportAsset` (`{ fileName, contentType, sizeBytes, localUri?, body?, headerBytes? }`).
   - Cancellation (`result.canceled === true` or Web empty selection): exits cleanly without error and preserves any previous error banner state cleanly.
2. **Pre-Upload Client Validation (UI Feedback Only; Backend Remains Authoritative):**
   - Scrub filename control characters & slashes matching backend rules (`1 .. 180` chars, reject unsafe patterns).
   - Require extension `.pdf`, `.jpg`, `.jpeg`, or `.png` and infer/verify MIME matches extension strictly (`application/pdf`, `image/jpeg`, `image/png`). If native picker omits `mimeType` on Android, infer strictly from validated extension **and verify magic bytes**; if native `mimeType` is present and disagrees with extension (e.g. `foo.pdf` with `image/png`), reject cleanly.
   - Check actual local file size (`1 byte .. 5 * 1024 * 1024 bytes`).
   - Read first **16 bytes** (native `FileHandle.readBytes(16)` / Web `chosen.slice(0, 16).arrayBuffer()`) and verify magic header (`%PDF-`, JPEG `FF D8 FF`, PNG `89 50 4E 47 0D 0A 1A 0A`) matches the declared MIME type!
   - If invalid: immediately delete temporary cached copy (`localUri`), surface clear accessible error (`Invalid file type`, `File extension/content mismatch`, or `File exceeds 5 MB maximum`), and never call `/reports/upload-url`.
3. **Preview & Explicit Upload / Cancel UI (`AppointmentDetailScreen`):**
   - Renders preview card showing `fileName`, human-readable size (e.g., `1.24 MB`), MIME badge, **Upload Report** button, **Cancel Selection** button, and progress indicator (`0% .. 100%` or busy state).
4. **Online 3-Step Upload & Idempotent Recovery:**
   - Captures `(startingUserId, startingAppointmentId)` and `uploadAbortController` + `pendingConfirmReportIdRef` (if S3 PUT succeeded and `/confirm` failed transiently, **Retry Upload** calls `confirmReportUpload` cleanly instead of creating an orphan duplicate pending report in DynamoDB/S3; if `/upload-url` or S3 PUT failed, retry re-requests pre-signed PUT cleanly).
   - Calls `assertActivePatientSession()` before `/upload-url`, after `/upload-url`, before/after S3 `PUT`, and after `/confirm`. If logout, account switch, or unmount occurs mid-upload -> aborts native upload task (`cancelAsync()` / `AbortController`), deletes temp cache file, and returns silently without leaking errors or updating stale screen state.
   - Cleans up temporary cached `file://` file on completion, cancel, scope change, logout, or unmount.
5. **Authorized Download:**
   - Patient (owner) and approved assigned Doctor open `CONFIRMED` reports via `openAuthorizedReportDownloadOnline` (short-lived signed URL opened in `expo-web-browser`, never persisted locally). Admin accounts stay blocked on mobile (`ADMIN_WEB_ONLY` + `AppointmentDetailScreen` returns `null`).

---

## 4. Exact Files Expected to Change (Once Approved)

| File | Planned Change |
| :--- | :--- |
| [package.json](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/package.json) & `package-lock.json` | Add `expo-document-picker` (`~58.0.5`) and `expo-file-system` (`~58.0.16`) via `npx expo install` |
| [app.json](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/app.json) | *(Optional — only if iOS iCloud storage is requested; not needed for standard Android APK & local Files)* |
| [src/services/api/mediaAndPayments.ts](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/src/services/api/mediaAndPayments.ts) | Add `ReportSessionAbortedError`, strict extension+MIME+16-byte magic-header validator (`detectReportMagicMime`), lazy `expo-document-picker` & `expo-file-system` native adapter with `finally` temp cache cleanup, streaming binary `PUT` with progress (`createUploadTask` on native / `fetch` on Web & unit tests), session guards, and confirm-retry support |
| [src/features/appointments/AppointmentDetailScreen.tsx](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/src/features/appointments/AppointmentDetailScreen.tsx) | Replace direct pick-and-upload trigger with accessible **Select Report** -> Preview (`fileName`, `size`, **Upload Report**, **Cancel Selection**) -> Progress / Loading / Error / **Retry Upload** UI; wire `uploadLockRef`, `uploadSeqRef`, abort + cache cleanup on unmount / logout / account switch |
| `tests/unit/nativeDocumentPickerReports.test.tsx` (new) | Dedicated mocked-picker Jest suite covering all 18 required test scenarios cleanly with 0 `act()` warnings |
| [tests/unit/m4UiWorkflowsAndRealtime.test.tsx](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/tests/unit/m4UiWorkflowsAndRealtime.test.tsx) & [m5E2eAndSecurity.test.tsx](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/tests/unit/m5E2eAndSecurity.test.tsx) | Update/verify regression parity with enhanced `validateReportSelection` and report UI states |

---

## 5. Security Considerations & Controls

- **Zero Client-Only Trust:** Extension, MIME, size, and 16-byte magic-header validation on device give immediate UX feedback and stop bad files pre-upload; backend `reportService.ts` independently re-validates filename/XSS/SQLi, ownership, appointment state, 5 MiB S3 `contentLength`, and first-16-byte magic signature before moving objects from `staging/` to `validated/`.
- **Private Storage & Cache Hygiene:** Never store raw PDF/image binaries, `uploadUrl`, `downloadUrl`, or `localUri` inside SQLCipher SQLite, `AsyncStorage`, or `SecureStore`. Always delete temporary `copyToCacheDirectory` files (`file://`) in cleanup handlers.
- **Role & Ownership Enforcement:** Only `PATIENT` sees **Select Report**; `PATIENT` and assigned approved `DOCTOR` see **Open Authorized Report** on `CONFIRMED` reports; `ADMIN` remains locked out on mobile; caller identity (`userId === startingUserId`) and active session are revalidated around every async step.
- **Duplicate & Race Protection:** Single-flight `uploadLockRef`, monotonic scope sequence (`loadSeqRef`), abort handles on logout/switch/unmount, and idempotent `/confirm` retry on `pendingConfirmReportId`.

---

## 6. Comprehensive Test Plan (Mocked Picker/FS Layer)

Add Jest tests (explicitly labeled as **mocked `expo-document-picker` and `expo-file-system`**, separate from physical device verification):
1. Valid PDF selection (`%PDF-`), preview display, S3 PUT + confirm -> `CONFIRMED`.
2. Valid JPG selection (`FF D8 FF`) upload & confirmation.
3. Valid PNG selection (`89 50 4E 47 0D 0A 1A 0A`) upload & confirmation.
4. Unsupported file type (e.g. `.exe` / `text/plain` / spoofed `.pdf` containing PNG/HTML bytes) -> rejected before `/reports/upload-url`, temp cache deleted.
5. File larger than 5 MB (both `asset.size > 5 MiB` and native `File.size > 5 MiB` with undefined `asset.size`) -> rejected with 0 bytes loaded into memory.
6. User cancels document picker (`canceled: true`) -> no false error, previous state preserved.
7. Picker permission / OS / filesystem read error -> friendly error surfaced, no crash.
8. Missing or unreadable file URI (`!asset.uri` / `!file.exists`) -> rejected cleanly.
9. Step 1 `/reports/upload-url` API failure (`400`/`403`/`409`/`429`) -> clear error, retry remains available.
10. Step 2 S3 PUT failure (HTTP `403` / `500` / network drop) -> staging fails safely, Retry works cleanly.
11. Step 3 `/reports/:reportId/confirm` failure (`415` magic mismatch / transient `503` timeout) -> transient error allows idempotent `/confirm` retry without re-uploading duplicate S3 objects.
12. Duplicate upload taps (`uploadLockRef`) -> second tap ignored while upload in progress.
13. Logout mid-picker or mid-upload (`performFailClosedLogout`) -> upload aborted, temp cache cleaned, no stale failure state shown.
14. Account switching (`pat-1 -> pat-2`) mid-upload -> Patient 1's upload aborts and never mutates Patient 2's screen.
15. Appointment ownership mismatch / switched appointment (`403` / `appointmentId` changed mid-upload) -> handled safely.
16. Network loss before/during upload and recovery retry -> offline blocked cleanly (`NETWORK_ERROR`), retry succeeds once online.
17. Successful upload -> report list refreshes -> authorized Patient/Doctor opens signed download URL via `openAuthorizedReportDownloadOnline` (ephemeral, nothing persisted).
18. Web `<input type="file">` upload regression parity (`Platform.OS === "web"` path stays intact).

---

## 7. Native Android & iOS Verification Steps (Post-Implementation Build)

*(Requires JDK 17/21 + Android SDK `ANDROID_HOME` or EAS Build CLI — not currently installed on host.)*
1. Run `npx expo install expo-document-picker expo-file-system` -> verify `npx expo lint`, `npx expo-doctor`, and `npm test`.
2. Prebuild & compile native APK (`npx expo prebuild --platform android && cd android && ./gradlew assembleRelease`, or `npx eas-cli build --platform android --profile preview`).
3. Install APK via `adb install -r ...app-release.apk` on Android 13+ & iOS dev build:
   - Verify **PDF, JPG, PNG** selection from Android Files / Google Drive (`content://` -> `copyToCacheDirectory: true` -> cache cleanup verified in app cache dir).
   - Verify **> 5 MB** file rejection and renamed `.exe`/`.txt` -> `.pdf` spoofing rejection.
   - Verify **Cancel** returns cleanly without error banner.
   - Verify **Offline block** & **Network drop mid-PUT** recovery.
   - Verify **Patient -> Doctor** authorized pre-signed download opens securely via Chrome Custom Tabs / SFSafariViewController without saving to shared Downloads/Gallery unless user saves manually.

---

## 8. Known Limitations & Risks

1. **Android `content://` Provider Size/MIME Omissions:** Some third-party cloud providers (e.g., Google Drive / WhatsApp Documents) omit `asset.size` or supply generic `application/octet-stream` MIME types. Reading actual cached `File.size` and 16-byte magic headers after `copyToCacheDirectory: true` mitigates this reliably; however, downloading huge cloud-backed files into cache during `copyToCacheDirectory: true` happens inside Android's system copy before JS reads `File.size`.
2. **`expo-file-system/legacy` Deprecation Horizon:** SDK 58 supports `expo-file-system/legacy` (`createUploadTask` with `BINARY_CONTENT` + progress), whereas future Expo SDKs (59+) may eventually retire `/legacy`. Isolating the native binary PUT behind an adapter function in `mediaAndPayments.ts` makes future migration to streaming `File`/`fetch` trivial without touching UI or backend contracts.
3. **Host Build Toolchain Blocker:** Native APK build (`JDK 17/21` + `ANDROID_HOME` or EAS credentials) is not present on this host, so physical Android/iOS picker testing remains blocked until build tooling is available.

---

## 9. Implementation & Verification Record (2026-12-07)

- Installed/aligned dependencies with the approved `npx expo install expo-document-picker expo-file-system` command. `npm ls --depth=0` reports `expo-document-picker@58.0.5` and `expo-file-system@58.0.16`.
- Implemented native document selection using `expo-document-picker` with `copyToCacheDirectory: true`; kept the Web `<input type="file">` path. Native upload uses `expo-file-system` `File.createUploadTask` with binary content, progress, foreground cancellation, and no Base64/file-sized JS read. Web uploads use `XMLHttpRequest` progress for browser `Blob` files; injected fetch remains available to tests.
- Added strict 5 MiB, filename, extension/MIME, and PDF/JPEG/PNG signature checks (`FileHandle` opened read-only for 16-byte header verification and closed unconditionally in `finally`). Backend upload-url/confirm validation remains authoritative.
- Added confirmation-only retry after successful S3 PUT, so retries reuse the original pending report ID and do not request another URL or upload bytes again. Failed or aborted S3 PUTs never enter confirmation-only retry state.
- **Post-Audit Security & Lifecycle Fixes Resolved (Audit Finding 5 & Finding 6):**
  - **Upload Ownership & Cache Cleanup Isolation (`AppointmentDetailScreen.tsx`):** Added `ActiveUploadAttempt` (`token`, `controller`, `userId`, `appointmentId`, `file`) ownership tracking (`isOwnedUploadAttempt`, `canMutateScopeUi`, `clearOwnedSelectedReport`), single-flight `WeakMap` cache cleanup (`cleanupFileOnce`), separated report selection/upload busy flags (`isSelectingReport`, `isUploadingReport`) from unrelated `actionBusy` operations, exposed `"Cancel Upload"` throughout `"uploading"` and `"confirming"`, and revalidated session + ownership after every awaited cleanup. Older aborted, cancelled, or logged-out uploads cannot clear or overwrite a newer upload's file, cache, progress, stage, or busy state.
  - **`AbortSignal` Propagation (`apiClient.ts`, `portalApi.ts`, `mediaAndPayments.ts`):** Propagated `AbortSignal` into `portalApi.requestReportUploadUrl` and `portalApi.confirmReportUpload` and underlying `fetchFn` requests (`createExternalAbortError` without misclassifying aborts as network errors), and enforced `signal?.aborted` checks immediately before `onPendingConfirmReportId` and after cache cleanup.
- **Verification Results (Mocked Suite + Static Tooling):**
  - **Jest:** **8/8 suites passed, 95/95 tests passed** (`11.621 s`, `0` skipped, `0` React `act()` warnings), including all 7 post-audit regression tests (`Upload #1` cancelled / late-settle race vs `Upload #2`, logout/account-switch late-settle race, `FileHandle.readBytes()` throwing with `handle.close()` in `finally`, native S3 HTTP `403` blocking `/confirm`, UI `"Retry Confirmation"` retry without duplicate PUT/URL, cancellation during `/upload-url` or `/confirm`, and cancellation during temporary cache cleanup).
  - **Coverage:** **80.5% statements**, **82.09% lines** (`73.73%` branches, `79.22%` functions).
  - **TypeScript & ESLint:** `tsc --noEmit` passed (exit `0`); `npx expo lint` passed (`0` errors, `0` warnings).
  - **Expo Doctor & Hygiene:** `npx expo-doctor` passed (**20/20 checks passed**); `git diff --check` passed; secret scan found `0` matches across 80 files.
- **Remaining Pending Validation:** Jest suites mock document picker, file-system transfer, S3, SQLCipher PRAGMAs, Razorpay Checkout, and backend endpoints. Native Android/device validation (real `expo-document-picker`, S3 streaming `UploadTask`, `CheckoutActivity`, and APK build) remains pending a host/EAS Android build toolchain.
