# AI Agent Instructions — Doctor Appointment & Report System (Mobile)

## 1. Project Purpose

Build the React Native mobile client for **Option C: Doctor Appointment + Report System** using Expo.

Core workflow:
1. Patient registers/signs in with email OTP.
2. Patient views doctors/availability and books an appointment.
3. Doctor confirms or rejects the appointment.
4. Patient uploads a PDF/JPG/PNG report.
5. Doctor securely views the report and adds a prescription.
6. Users receive in-app/email notifications and see status changes.

The mobile app must use the same Cognito user pool, identities, roles, and backend APIs as the web application.

## 2. Non-Negotiable Assignment Requirements

### Mobile
- React Native with Expo.
- Produce one installable Android APK for submission/testing.
- Same login/account as the web app.
- Offline mode must work: users can view previously fetched data and add new data while offline; queued changes automatically sync when connectivity returns.

### Shared backend/platform
- All APIs run on AWS Lambda behind API Gateway.
- DynamoDB is the primary database. Do not use MongoDB, MySQL, or PostgreSQL.
- S3 bucket is private. Medical files are accessible only using short-lived pre-signed URLs after authorization.
- AWS Cognito/JWT authentication.
- No EC2 and no secrets in source code.

### Functional requirements
- Real email OTP at registration and login; no fake login.
- Roles: Admin, User, Other (agree exact mapping to Admin, Patient, Doctor before implementation).
- Enforce authorization on the backend; hiding screens is not security.
- CRUD with pagination, search, and filters; support a test dataset of at least 1,000 records.
- File upload: PDF/JPG/PNG only, maximum 5 MB.
- Status updates without manual refresh.
- Razorpay Test Mode: success, failure, and refund.
- In-app and email notifications.
- Audit logs in DynamoDB recording who changed what and when.
- Admin charts for daily and status-wise counts (mobile may show a compact dashboard if required by role).
- Validation, rate limiting, and tests for SQLi/XSS-style malicious inputs.

### Code quality/submission
- Minimum 40 meaningful commits across repositories.
- Required solution folders: `/frontend-web`, `/frontend-mobile`, `/backend`, `/infra`, `/tests`; coordinate their exact placement with the parent workspace and web/backend repositories.
- Backend coverage: assignment minimum 70%; COE workflow target 100%. Report measured coverage honestly.
- README: architecture, setup under 10 minutes, AWS cost estimate, and one-more-week note.
- IaC for Lambda, DynamoDB, S3; COE specifies JSON SAM/CloudFormation file `/infra/sam_template_prod.json`.
- Submit hosted web link, APK Drive link, public GitHub repo, public 3-minute demo, and Postman collection for all APIs.

## 3. Technology and Architecture

- React Native + Expo (retain the scaffolded SDK/version unless an upgrade is discussed and approved).
- TypeScript.
- React Navigation or Expo Router: inspect the current scaffold and choose one navigation approach; do not mix navigation systems.
- Shared backend: API Gateway + Lambda.
- Cognito for authentication.
- DynamoDB for data.
- Private S3 for reports.
- Razorpay Test Mode.
- Offline local persistence using a suitable local database/storage solution; compare options before choosing.
- Network/connectivity detection and a durable sync queue.
- Tests using the project's existing test setup; add focused unit/integration tests.

Do not add Express, MongoDB, MySQL, or a separate backend to the mobile app.

## 4. Recommended Feature-Oriented Folder Structure

Inspect the existing Expo scaffold first. Propose a migration plan and obtain approval before moving/deleting generated files.

```text
doctor-appointment-mobile/
├── .agents/
│   ├── history/
│   └── skills/
│       ├── instructions.md
│       └── skills.yaml
├── assets/
│   ├── fonts/
│   ├── icons/
│   └── images/
├── src/
│   ├── app/                 # Expo Router routes, if Expo Router is selected
│   │   ├── (auth)/
│   │   ├── (patient)/
│   │   ├── (doctor)/
│   │   ├── (admin)/
│   │   └── _layout.tsx
│   ├── components/
│   │   ├── ui/
│   │   ├── layout/
│   │   └── feedback/
│   ├── features/
│   │   ├── auth/
│   │   ├── appointments/
│   │   ├── doctors/
│   │   ├── reports/
│   │   ├── prescriptions/
│   │   ├── payments/
│   │   ├── notifications/
│   │   └── admin-dashboard/
│   ├── navigation/          # Use if React Navigation is selected instead
│   ├── services/
│   │   ├── api/
│   │   ├── auth/
│   │   ├── storage/
│   │   ├── sync/
│   │   └── realtime/
│   ├── database/            # Local database schema, migrations, repositories
│   ├── hooks/
│   ├── context/
│   ├── types/
│   ├── utils/
│   ├── constants/
│   └── theme/
├── tests/
│   ├── unit/
│   └── integration/
├── app.json
├── eas.json                 # If EAS Build is selected
├── .env.example
├── README.md
└── package.json
```

Feature module convention:
```text
features/appointments/
├── components/
├── hooks/
├── screens/
├── services/
├── schemas/
├── types/
└── index.ts
```

Rules:
- Keep screens focused on presentation and orchestration.
- Put API calls and business logic in service/domain modules.
- Keep local persistence behind repositories so screens do not depend on a storage vendor.
- Keep online server data and offline pending mutations distinguishable.
- Do not create duplicate copies of the same appointment/report in unrelated stores.
- Use a single navigation strategy and typed route parameters.

## 5. Authentication and Role Access

- Use the same Cognito User Pool and app-client configuration as web.
- Implement real email OTP verification at registration and login according to the configured Cognito flow.
- Never store passwords or OTP codes in local storage.
- Store tokens using platform-appropriate secure storage; do not use plain AsyncStorage for long-lived secrets.
- Handle token refresh/expiry, logout, OTP resend cooldown, and network failures.
- Resolve role from trusted backend/Cognito claims. Do not trust a role passed from the client.
- Hide inaccessible screens for usability, but backend authorization remains mandatory.
- Admin, Patient, and Doctor permissions must be agreed before feature implementation.

## 6. Offline-First Behavior and Automatic Sync

This is a mandatory evaluated feature. Do not implement a superficial “offline banner” and call it offline support.

### Required behavior
- Previously fetched data can be viewed while offline.
- User can create new supported records while offline (for example, request/book an appointment where the business rules allow it).
- Offline changes are stored durably in a local database and added to a sync queue.
- When connectivity returns, queued operations sync automatically.
- Show pending, syncing, synced, and failed states.
- Retry transient failures with bounded backoff; do not retry forever.
- Preserve user-entered data if sync fails.
- Handle duplicate submissions and app restarts safely.
- Resolve conflicts explicitly. Do not silently overwrite newer server data.
- Do not claim an appointment is confirmed while offline; show “pending sync” until the server confirms it.
- Payment processing must require connectivity. Never queue a payment as if it succeeded offline.
- Sensitive report files must not be casually cached in public/shared storage. Define an approved secure offline policy before implementing report downloads.

### Sync design requirements
Before coding, compare local storage options and explain trade-offs (for example SQLite/Expo SQLite versus another supported local database).
Define:
- Local record schema and sync metadata.
- Outbox/queue schema with operation ID, entity type, entity ID, action, payload, created time, retry count, and status.
- Idempotency strategy for create/update requests.
- Conflict policy per entity.
- Reconnect trigger and app-start recovery.
- Server response handling and queue cleanup.
- User-visible sync status and manual retry for failed items.

Illustrative conceptual queue item (adapt to the selected database):
```ts
type SyncQueueItem = {
  operationId: string;
  entityType: "appointment";
  entityId: string;
  action: "create" | "update";
  payload: unknown;
  createdAt: string;
  retryCount: number;
  status: "pending" | "syncing" | "failed";
};
```

Do not implement this data structure blindly; first document the design and obtain approval.

## 7. API Integration and Data Contracts

- Backend APIs are the source of truth. Do not invent endpoint paths.
- Agree endpoint, method, authentication, request/response DTOs, pagination cursor, and errors with backend before implementation.
- Add typed API service functions; do not call fetch directly from every screen.
- Attach a valid Cognito access token to protected API calls.
- Apply timeouts and clear offline/network error handling.
- Do not put AWS credentials or Razorpay secret keys in the app.
- The backend team must generate/update a Postman collection JSON covering every API. Keep it in the agreed shared location and update it as APIs change.

## 8. Secure Reports and Uploads

- Allow PDF, JPG, and PNG only; maximum 5 MB.
- Validate type and size on-device for feedback and repeat validation on backend.
- S3 remains private.
- Request a short-lived pre-signed upload URL from the backend, upload to S3 using that URL, then call backend to finalize/store metadata.
- Persist the S3 object key and report metadata in DynamoDB, not the file bytes.
- Download/view only through a short-lived pre-signed URL after backend authorization.
- Do not expose permanent public S3 URLs or log signed URLs.
- COE mentions Multer. Direct mobile-to-S3 pre-signed upload does not use Multer in the API request path. Before implementation, ask the backend agent to compare the required approaches and obtain approval; never weaken private-bucket/pre-signed-URL requirements.

## 9. Realtime, Payments, and Notifications

- Appointment status updates must appear without manual refresh. Compare WebSocket, AppSync, and polling options for web/mobile support and cost before selecting.
- Razorpay Test Mode only. Payment requires network connectivity. Backend verifies payment signature/status and handles success, failure, and refund.
- Never trust a client-side “payment successful” response as final proof.
- Provide in-app notification screens/badges and handle email notifications through backend services.
- Ensure users only receive their own notifications and appointment data.

## 10. Security and Privacy

- No secrets in source, app config committed to Git, or public environment variables.
- Use secure token storage and clear tokens on logout.
- Backend validates every request, verifies JWT, enforces role/ownership checks, and rate-limits sensitive endpoints.
- Validate file MIME/type, extension, size, and ownership on backend.
- Keep report data private; avoid unnecessary local copies and diagnostic logs containing patient data.
- Test unauthorized role access, invalid payloads, oversized files, unsupported types, and XSS-like input.
- Do not rely on client-side validation for security.

## 11. Development Workflow — Follow Every Time

At the beginning of every new AI chat:
1. Read `.agents/skills/skills.yaml`.
2. Read this `instructions.md` completely.
3. Summarize the rules and acknowledge before coding.

For each feature:
1. Discuss requirements first; do not write implementation code immediately.
2. List approaches, trade-offs, and an industry-aligned recommendation in a Markdown file.
3. Identify dependencies, backend API contracts, AWS setup, and required accounts.
4. Implement/coordinate infrastructure and backend APIs first; then web client; then mobile client.
5. Implement mobile screens and offline behavior against the agreed contracts.
6. Add tests and run them; report actual results.
7. Ask the student to manually verify on emulator/device.
8. Never commit until the student confirms manual verification and explicitly approves.
9. Update `.agents/history/` with implementation details, design decisions, setup commands, tests, manual checks, and likely interview/viva questions with answers.

Always get explicit approval before editing files, moving the Expo scaffold, installing packages, changing configuration, deploying, or committing. Never claim completion without verification.

## 12. Environment and Secrets

- Use local ignored environment files and provide `.env.example` containing placeholder names only.
- Never embed AWS access key/secret, Cognito secrets, Razorpay secret, or production credentials in the app.
- Do not ask the user to paste secrets into chat.
- Keep development and production settings separate.
- Verify secrets are excluded from Git.

## 13. APK Build and Verification

- Produce one Android APK that can be installed directly for testing.
- Inspect the current Expo SDK and native dependencies before selecting EAS Build or another supported build path.
- If using EAS, configure the appropriate APK build profile in `eas.json`; ensure the output is APK, not only an AAB.
- Provide the exact generated APK path/link only after the build succeeds and the file exists.
- Give installation steps for a physical Android phone or emulator.
- Test fresh install, login, role access, offline read, offline create, automatic sync after reconnect, report upload, and payment failure flow.
- Do not claim the APK is ready until a successful build and installation test are confirmed.

## 14. Testing and Definition of Done

For each feature:
- Unit-test business logic, validators, local repositories, and sync queue behavior.
- Test API integration with the development backend.
- Test app restart while offline with pending queued changes.
- Test reconnect, duplicate prevention, retry, and conflict handling.
- Test role-specific screens and forbidden operations.
- Run lint/typecheck/build and report actual results.
- Manually verify on a device/emulator before commit.

## 15. Documentation and Demo

Maintain README with architecture, setup under 10 minutes, environment configuration, AWS cost estimate, APK build/install, and one-more-week note.

Keep Postman collection JSON for every backend API in the agreed shared location.

The 3-minute public demo must show two roles, offline viewing and adding data, automatic sync, report upload, and payment failure. The submission also needs the hosted web URL, APK Drive link, public GitHub repository, and Postman collection.
