# Phase 3 Mobile — Stage M1 History (`doctor-appointment-mobile`)

**Status:** Implemented and verification-hardened locally — Pending commit approval (do NOT commit, push, deploy, or start M2)

## Scope & Files Modified / Created

### Prerequisite Configuration & Packages (Approved)
- `app.json`: Added `android.package` (`com.cybernetics.doctorappointment`), `expo-sqlite` plugin with `{ "useSQLCipher": true }`, and `expo-secure-store` plugin.
- `package.json` / `package-lock.json`: Added approved runtime dependencies (`@react-native-community/netinfo`, `expo-crypto`, `expo-secure-store`, `expo-sqlite`), approved test & lint devDependencies (`@testing-library/react-native`, `@types/jest`, `eslint@^9.39.5`, `eslint-config-expo@~58.0.4`, `jest`, `jest-expo`), and `test` / `typecheck` scripts.

### M1 Source, Hardening & Test Files
- `.env.example`: Public `EXPO_PUBLIC_API_BASE_URL` and `EXPO_PUBLIC_WS_ENDPOINT` template (no secrets).
- `src/constants/env.ts`: `normalizeApiBaseUrl`, `normalizeWsEndpoint`, `loadMobileEnv`, and `resolveApiUrl` enforcing `https://`/`wss://` except local development hosts (`localhost`, `127.0.0.1`, `[::1]`, `10.0.2.2`) and rejecting embedded credentials.
- `src/types/api.ts`: Shared DTOs matching backend auth, `/me`, doctor/slot, appointment, report, prescription, payment, notification, and cursor pagination contracts.
- `src/types/css.d.ts`: Module declarations for `*.module.css` (`Readonly<Record<string, string>>`) and `*.css` side-effect imports.
- `src/components/app-tabs.web.tsx`: Aligned `TabButton` `ref` prop type (`Omit<TabTriggerSlotProps, 'ref'> & { ref?: ComponentPropsWithRef<typeof Pressable>['ref'] }`) with React Native Web `Pressable`.
- `src/hooks/use-color-scheme.web.ts`: Replaced `useEffect` `setState` hydration flag with `useSyncExternalStore` to satisfy `react-hooks/set-state-in-effect`.
- `src/services/auth/secureSession.ts`: `SecureSessionManager` storing tokens, 256-bit SQLCipher key (`docappt_db_key_v1`), and wipe state (`docappt_wipe_pending_v1`) exclusively in `expo-secure-store`, with single-flight refresh deduplication, `sessionGeneration` post-logout race protection, and sequential fail-closed logout.
- `src/services/api/apiClient.ts`: `createMobileApiClient` supporting `GET`/`POST`/`PATCH`/`DELETE`, `12_000ms` timeout normalization, Bearer token injection, `Idempotency-Key` validation/header forwarding, single `401` refresh/retry, and fail-closed logout when retry returns `401`.
- `src/services/auth/authApi.ts`: `createMobileAuthApi` and `parseAccountRestriction` covering `/auth/register` (strictly `{ name, email }`), `/auth/register/confirm`, `/auth/register/resend`, `/auth/otp/request`, `/auth/otp/verify`, `/me` role/status hydration, `DOCTOR_PENDING_APPROVAL` and `ACCOUNT_SUSPENDED` structured `403` wipe handling, and `ADMIN_WEB_ONLY` fail-closed rejection on mobile.
- `eslint.config.js`: Expo flat ESLint configuration (`eslint-config-expo/flat`).
- `jest.config.js` & `tests/unit/m1AuthAndApi.test.ts`: Jest (`jest-expo`) unit test suite covering 14 test cases across env validation, `SecureSessionManager`, `MobileApiClient`, and `MobileAuthApi`.
- `docs/02-increment9b-mobile-integration-plan.md`: Updated status header for Stage M1.

## Verification Summary
- `npm test`: **14/14 tests passed** (`tests/unit/m1AuthAndApi.test.ts`).
- `npm run typecheck` (`tsc --noEmit`): **0 errors** across the entire project.
- `npx expo lint`: **0 errors, 0 warnings**.
- `npx expo-doctor`: **20/20 checks passed. No issues detected!**
- `npx expo config --type public`: Confirmed `sdkVersion: '58.0.0'`, `android.package: 'com.cybernetics.doctorappointment'`, `useSQLCipher: true`, and `expo-secure-store` plugin with no secrets exposed.
- `git diff --check`: Passed cleanly (`0` whitespace errors).
- `doctor-appointment-web`: Verified clean and untouched (`## main...origin/main [ahead 8]`).

## Next Stage (Not Started)
- Stage M2: Encrypted SQLite (`expo-sqlite` + SQLCipher) initialization, migrations, typed DAOs, and fail-closed local DB wipe hook integration (`registerCleanupHooks`).
