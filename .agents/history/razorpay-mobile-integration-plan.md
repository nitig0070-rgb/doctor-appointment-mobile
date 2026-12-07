# Razorpay Mobile Integration — COE Section 7 (`doctor-appointment-mobile`)

**Status:** Implemented & Unit-Verified (Mocked SDK) — Physical Android Device / Native APK Verification Pending Host Toolchain  
**Repository:** `doctor-appointment-mobile` (`Expo ~58.1.1`, `React Native 0.88.1`, `React 19.3.0`, New Architecture enabled)  
**Shared Backend:** `doctor-appointment-web/backend` (unmodified; reuses `/appointments/:apptId/payments/*` APIs)

---

## 1. Implementation Summary

### Approved Package & Native Plugin Setup
- Installed **`react-native-razorpay@3.0.0`** (`dependencies` in `package.json`, `peerDependencies: react >=16.8.0, react-native >=0.66.0`, TurboModule/New Architecture `RNRazorpayCheckout` codegen + `com.razorpay:checkout:1.6.41`).
- Created [plugins/withRazorpayProguard.js](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/plugins/withRazorpayProguard.js) to append official Razorpay ProGuard keep rules into `android/app/proguard-rules.pro` idempotently during `expo prebuild`.
- Registered `"./plugins/withRazorpayProguard"` in [app.json](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/app.json) and added `LSApplicationQueriesSchemes` (`["tez", "phonepe", "paytmmp"]`) under `ios.infoPlist`.
- Created ambient TypeScript definitions in [src/types/react-native-razorpay.d.ts](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/src/types/react-native-razorpay.d.ts).

### Backend Contracts, Checkout Adapter & UI
- [src/types/api.ts](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/src/types/api.ts) & [src/services/api/portalApi.ts](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/src/services/api/portalApi.ts): Tightened `VerifyPaymentResponse` (`{ paymentOrder, appointmentPaymentStatus, alreadyPaid }`) and `RecordPaymentFailureResponse` (`{ attempt, appointmentPaymentStatus, replayed }`) to match backend `paymentService.ts`.
- [src/services/api/mediaAndPayments.ts](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/src/services/api/mediaAndPayments.ts):
  - `defaultNativeRazorpayCheckoutRunner()`: Lazily loads `react-native-razorpay` via `require()` inside the native branch on Android/iOS (and rejects Web browser runs cleanly—no WebView imitation).
  - `classifyRazorpaySdkError()`: Normalizes cancellation (`code: 0 / 2`, `payment_cancelled`) vs gateway failures and extracts optional `metadata.payment_id`.
  - `executeNativeRazorpayCheckoutFlow()`: Implements the exact COE Section 7 sequence (`POST /payments/order` -> `RazorpayCheckout.open` with backend `keyId`, `order_id`, immutable `amountPaise`, `retry: { enabled: false }` -> session/user revalidation -> duplicate callback dedupe -> `POST /payments/verify` -> verified `"PAID"` only after backend confirmation; timeout/network -> `verification_pending`; cancel -> `/payments` reconcile; failure -> `POST /payments/fail`).
- [src/features/appointments/AppointmentDetailScreen.tsx](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/src/features/appointments/AppointmentDetailScreen.tsx):
  - Removed all manual `rzp-payment-id-input`, `rzp-signature-input`, and manual verify/fail inputs.
  - Replaced with **Pay Now** (`testID="create-payment-order-button"`), single-flight double-tap lock (`paymentLockRef`), duplicate payment callback dedupe (`processedPaymentKeysRef`), `AppState` foreground reconciliation listener, **Reconcile Payment Status** button on verification timeout/pending states, and sanitized payment/attempt/refund history.

---

## 2. Testing Evidence (Mocked SDK vs Real Hardware)

- **[tests/unit/razorpayCheckoutIntegration.test.tsx](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/tests/unit/razorpayCheckoutIntegration.test.tsx):**
  - Verifies: absence of manual payment inputs; order creation + backend-authoritative `RazorpayOptions`; SDK success callback -> `/payments/verify` -> `PAID`; invalid signature (`400 BAD_REQUEST`) rejection without marking `PAID`; user cancellation + `/payments` reconciliation + retry; gateway failure -> `/payments/fail`; `/verify` network timeout -> `pending_reconcile` + `AppState` background/foreground recovery; double-tap **Pay Now** protection; duplicate callback deduplication; logout/account-switch abort mid-checkout; secret-free logs; and native `react-native-razorpay` delegation vs Web rejection.
- **[tests/unit/m5E2eAndSecurity.test.tsx](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/tests/unit/m5E2eAndSecurity.test.tsx):** Updated `/payments/verify` and `/payments/fail` simulator contracts to match backend `paymentService.ts` and ran `executeNativeRazorpayCheckoutFlow` end-to-end.
- **Boundary Notice:** Unit/E2E suites use a mocked `react-native-razorpay` module (`jest.mock("react-native-razorpay")`) and simulated backend HTTP handlers; live Razorpay `CheckoutActivity` native UI has **not** yet run on physical Android hardware.

---

## 3. Native Android Build & Device Verification Guide (Step 6)

### Current Host Environment Check
- `java -version`: `openjdk version "25.0.2"` (Amazon Corretto).
- `ANDROID_HOME` & `ANDROID_SDK_ROOT`: unset; `%LOCALAPPDATA%\Android\Sdk`: missing; `adb`, `gradle`, and `eas` CLI: not installed.

### Required Toolchain & Setup
- **Java:** **JDK 17 or JDK 21** (Android Gradle Plugin / React Native 0.88 build requirement; JDK 25 is incompatible with AGP tooling).
- **Android SDK:** Android SDK Platform 35 + Build-Tools 35.0.0 + NDK (`ANDROID_HOME` & `platform-tools` on `PATH` for `adb`).
- **Expo Prebuild / EAS:** Either EAS Cloud (`npm install -g eas-cli && eas login`) or local `npx expo prebuild --platform android`.

### Exact APK Build Commands & Expected Artifact Paths

#### Option A — Local Gradle Release APK
```bash
cd doctor-appointment-mobile
npx expo prebuild --platform android
cd android
./gradlew assembleRelease
```
- **Expected APK output path:** `doctor-appointment-mobile/android/app/build/outputs/apk/release/app-release.apk` (or `app/build/outputs/apk/debug/app-debug.apk` for `./gradlew assembleDebug`).

#### Option B — EAS Preview APK
```bash
cd doctor-appointment-mobile
npx eas-cli build --platform android --profile preview
```
- Produces an installable `.apk` configured via [eas.json](file:///c:/Users/Pc/Documents/Doctor-Appointment-System/doctor-appointment-mobile/eas.json) (`build.preview.android.buildType = "apk"`).

### Device Installation & Verification Steps
```bash
adb devices
adb install -r doctor-appointment-mobile/android/app/build/outputs/apk/release/app-release.apk
```
1. Sign in as a Patient (OTP) against the deployed backend and open a `PENDING` or `CONFIRMED` appointment.
2. Tap **Pay Now** -> confirm Razorpay Checkout launches natively with the Test Mode key (`rzp_test_*`) and exact appointment consultation fee.
3. Cancel Checkout once -> confirm UI stays unpaid and allows safe **Retry Pay Now** reusing/re-issuing the order without duplicate charges.
4. Trigger a failed test card/UPI flow -> verify **FAILED** attempt appears cleanly.
5. Complete a valid Test Mode payment -> confirm `CheckoutActivity` closes, `/payments/verify` confirms HMAC-SHA256 on backend, and UI transitions to **PAID** only after backend confirmation.

---

## 4. Company / Viva Interview Questions & Answers

1. **Why must mobile never embed `RAZORPAY_KEY_SECRET` or trust `RazorpayCheckout.open()`'s resolve callback as final payment proof?**  
   Anyone can decompile an APK or spoof client calls. Keeping `RAZORPAY_KEY_SECRET` strictly in AWS Secrets Manager inside backend Lambdas and validating `razorpay_signature` (HMAC-SHA256) + server-to-server `fetchPayment()` on the backend ensures amounts, currencies, and payment capture cannot be forged by a compromised mobile client.
2. **Why set `retry: { enabled: false }` and generate backend orders server-side?**  
   The backend computes the immutable `amountPaise` from the appointment fee snapshot and manages idempotent order reuse (`reusedOrder`). Disabling SDK-level hidden retries ensures failed payments flow cleanly back to our backend telemetry and user-controlled **Retry Pay Now** without confusing payment attempts.
3. **How do you handle network timeouts after Razorpay succeeds natively inside `CheckoutActivity`?**  
   Once the customer authorizes payment in `CheckoutActivity`, `POST /payments/verify` might time out. Mobile enters `"pending_reconcile"`, displays **Reconcile Payment Status** (and triggers automatic refresh on `AppState` resume), never marks `PAID` prematurely, and relies on backend idempotent `verifyPayment` / `POST /payments/webhook` reconciliation to surface authoritative status.
4. **Why is `react-native-razorpay` loaded lazily via `require()` inside the native runner and wrapped in a ProGuard Expo config plugin?**  
   `RazorpayCheckout.js` instantiates `new NativeEventEmitter(RazorpayEventEmitterModule)` on module evaluation, which fails on Web runtimes without the native module. Lazy `require()` inside the `Platform.OS !== "web"` runner keeps Web and Jest CommonJS unit code safe while invoking real `RNRazorpayCheckout` TurboModules on Android/iOS, and the config plugin preserves native Java callback classes during R8 minification (`proguard-rules.pro`).
