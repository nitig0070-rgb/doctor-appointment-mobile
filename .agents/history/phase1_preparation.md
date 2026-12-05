# Phase 1 — Project & Architecture Preparation (Doctor Appointment System)

## 1. Feature / Phase Description
Completed initial repository audit, toolchain verification, sparse-checkout & permission diagnosis, and Phase 1 mobile architecture + offline sync design for **Option C: Doctor Appointment + Report System**.

## 2. Inspection Findings
- **Mobile Repository (`doctor-appointment-mobile`):**
  - Remote: `https://github.com/nitig0070-rgb/doctor-appointment-mobile.git` (`main`, clean working tree, 3 commits).
  - Stack: Expo `~58.1.1`, React Native `0.88.1`, Expo Router `~58.0.34`, React `19.3.0`, TypeScript `~6.0.3`.
  - Navigation: Expo Router (`src/app/`) with `typedRoutes: true` and `reactCompiler: true`.
- **Web Repository (`doctor-appointment-web`):**
  - Remote: `https://github.com/nitig0070-rgb/doctor-appointment-web.git` (`main`, clean working tree, 2 commits).
  - Stack: Next.js `16.5.0` (App Router), React `19.3.1`, Tailwind CSS `4.3.3` (`@tailwindcss/turbopack`), TypeScript `^5`.
  - **Issue 1 (Sparse Checkout):** `.git/info/sparse-checkout` restricts working tree to `/.agents/` only; `app/` and `public/` are committed in `HEAD` (`e2b91de`) but hidden locally.
  - **Issue 2 (Windows ACL Blocker):** `doctor-appointment-web` lacks `HARDIK\Pc` write/FullControl permissions (unlike the parent workspace and `doctor-appointment-mobile`), blocking `git sparse-checkout disable` and file creation in `doctor-appointment-web`.
- **CLI Toolchain Verified:**
  - Installed: `node v24.22.0`, `npm 11.19.1`, `git 2.56.0.windows.2`, `docker 29.8.2`
  - Missing from PATH: `aws` CLI, `sam` CLI, `gh` CLI, `terraform`

## 3. Architecture & Template Updates Made
- Updated `.agents/skills/skills.yaml` in `doctor-appointment-mobile` from obsolete `node-backend-standards` (Express/Mongoose) to `expo-mobile-standards`.
- Moved obsolete `walkthrough.md`, `walkthrough_auth.md`, and `walkthrough_logout.md` into `.agents/history/archived_template/` with an explanatory `README.md` (Option 2 approved).
- Created `docs/01-mobile-architecture-and-offline-sync.md` defining:
  - Expo Router navigation (`(auth)`, `(patient)`, `(doctor)`) with Admin dashboard kept Web-focused.
  - Local persistence selection (`expo-sqlite` + `expo-secure-store` + `@react-native-community/netinfo`).
  - Durable `sync_queue` schema, idempotency strategy (`Idempotency-Key`), bounded retry backoff, and conflict policy.
  - Security boundaries (no offline payments; no casual caching of private medical reports).

## 4. Live Assignment Requirement Checklist (Phase 1 Baseline)

| Area | Requirement | Status |
| :--- | :--- | :--- |
| **Phase 1** | Inspect repos, Git status, sparse checkout, toolchain | Done |
| **Phase 1** | Archive legacy `walkthrough*.md` & update `skills.yaml` | Done |
| **Phase 1** | Mobile architecture & `expo-sqlite` offline sync design doc | Done |
| **Phase 1** | Web/Backend/DynamoDB/API/RBAC docs & Option B structure | Done |
| **Phase 2** | AWS SAM `/infra/sam_template_prod.json`, Lambda APIs, DynamoDB, Private S3, SES, Razorpay, WebSocket, Audit Logs, Postman, >=70% tests | Pending |
| **Phase 3** | Next.js Web app (Patient, Doctor, Admin charts, Real-time, Razorpay Test, Lighthouse >85, <2s load) | Pending |
| **Phase 4** | Expo Mobile app (Shared auth, Offline SQLite + Auto-sync, Report upload, Real-time, 1 Android APK) | Pending |
| **Phase 5** | E2E, Security (SQLi/XSS/RBAC), 1,000-record CRUD pagination/search/filter QA | Pending |
| **Phase 6** | AWS + Web deployment, APK Drive link, 40+ commits, README, 3-min demo video | Pending |

## 5. Commit Progress Log (`doctor-appointment-mobile`)
- Existing baseline commits: `e18d691`, `44edc09`, `2d6959c` (3 commits)
- Phase 1 feature-wise commits:
  1. `7594d6f` — `chore(agents): archive obsolete template walkthroughs and update mobile skill metadata` (pending push with Phase 1 batch)
  2. `97dee5c` — `docs(mobile): document Expo Router architecture, SQLite cache, and sync queue design` (pending push with Phase 1 batch)
  3. *(Current commit)* — `docs(history): record Phase 1 preparation, commit log, and viva notes`
- **Running Commit Count:** **6** commits in `doctor-appointment-mobile` + **6** commits in `doctor-appointment-web` = **12 meaningful commits** total toward the **40+ target**.

## 6. Likely Viva / Interview Questions (Phase 1)
1. **Why use `expo-sqlite` + `expo-secure-store` instead of `AsyncStorage`?**
   - `AsyncStorage` is unencrypted, lacks ACID transactions, and scales poorly for filtering/syncing 1,000+ records. `expo-sqlite` provides atomic transactions for an outbox `sync_queue` and indexed offline queries, while `expo-secure-store` protects Cognito tokens in OS Keystore/Keychain.
2. **How do you prevent duplicate appointment creation during mobile offline auto-sync?**
   - Each offline action generates a UUID `operation_id` sent as an `Idempotency-Key` header. Lambda checks a conditional DynamoDB `IDEMP#<userId>#<opId>` item so retries return the original result instead of creating duplicates.
3. **Why shouldn't payments work offline?**
   - Payment authorization requires live Razorpay order creation and server-side HMAC-SHA256 signature verification. Queuing a payment offline could misrepresent unpaid bookings as paid and create financial/security inconsistencies.
