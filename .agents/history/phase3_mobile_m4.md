# Phase 3 Mobile — Stage M4 History (`doctor-appointment-mobile`)

**Status:** Implemented and verified locally (M4 Gate passed; proceeding to Stage M5)

## 1. Scope & Files Added / Updated
- **Realtime & Online-Only Services:**
  - `src/services/realtime/wsClient.ts`: Ticket-authenticated `MobileRealtimeClient` (`POST /realtime/ws-ticket` -> `?ticket=...` ONLY, never JWT in WS URL), bounded exponential reconnect backoff, `AppState` background teardown, event deduplication, and `25s` foreground polling fallback when disconnected.
  - `src/services/api/mediaAndPayments.ts`: Online-only pre-signed S3 medical report upload (`PDF/JPG/PNG`, `<= 5 MB`) and download (`expo-web-browser`), plus online-only Razorpay Test Mode order/verify/failure handlers (never queued offline or stored in SQLite).
- **Session Provider & Role Route Guards:**
  - `src/context/AppSessionContext.tsx`: Boots session via `authApi.hydrateSession()`, initializes `EncryptedDatabaseClient`, starts `OfflineSyncEngine` + `MobileRealtimeClient`, handles `ADMIN_WEB_ONLY` fail-closed isolation, and propagates realtime updates & unread counts.
  - `src/features/auth/routeGuard.ts`: Pure role/status route redirection logic enforced by `src/app/_layout.tsx` and `src/app/(tabs)/_layout.tsx`.
- **UI Primitives & Screens:**
  - `src/components/ui/MobilePrimitives.tsx`
  - `src/features/auth/LoginScreen.tsx`, `RegisterScreen.tsx` (name + email only, no role choice), `AdminWebOnlyScreen.tsx`
  - `src/features/dashboard/DashboardScreen.tsx` (Patient approved doctor search/filter/pagination + Doctor assigned appointments), `AccountSyncScreen.tsx`
  - `src/features/doctors/DoctorBookingScreen.tsx` (date slots, online booking with `Idempotency-Key`, offline `PENDING_LOCAL` draft creation, conflict slot resolution)
  - `src/features/appointments/AppointmentsScreen.tsx` (paginated list, `Pending Sync (Offline Draft)` badge, failed draft Retry / Choose New Slot / Discard), `AppointmentDetailScreen.tsx` (Doctor confirm/reject/complete, Patient cancel, online-only reports, prescription create/amend with `expectedVersion`, Razorpay Test Mode order/verify/fail)
  - `src/features/prescriptions/PrescriptionsScreen.tsx` (role-scoped prescriptions + version history)
  - `src/features/notifications/NotificationsScreen.tsx` (unread badge, WebSocket status, offline toggle with `Pending Sync`, mark all read)
- **Expo Router Wiring:**
  - `src/app/_layout.tsx`, `src/app/index.tsx`, `src/app/login.tsx`, `src/app/register.tsx`, `src/app/admin-web-only.tsx`, `src/app/(tabs)/_layout.tsx`, `src/app/(tabs)/index.tsx`, `src/app/(tabs)/appointments.tsx`, `src/app/(tabs)/prescriptions.tsx`, `src/app/(tabs)/notifications.tsx`, `src/app/(tabs)/profile.tsx`, `src/app/doctor/[doctorId].tsx`, `src/app/appointment/[appointmentId].tsx`
- **Tests:**
  - `tests/unit/m4UiWorkflowsAndRealtime.test.tsx`: Role/route guards, auth registration/OTP, offline draft booking UI, Doctor appointment confirmation & hidden patient payment controls, prescription & notification offline toggle UI, ticket-only WebSocket deduplication, and online-only report/payment guards.

## 2. Known Native Limitation Noted in M4
- Native Android/iOS system file-picker UI requires `expo-document-picker` (not currently installed in approved `package.json`). Web supports `<input type="file">`, and `AppointmentDetailScreen` accepts `pickFileOverride` cleanly while informing native users cleanly if `expo-document-picker` has not been approved/installed yet.
