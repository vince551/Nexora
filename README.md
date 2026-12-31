# Nexora

**People, moving forward.** Nexora is a multi-company employee management SaaS. Each company creates a private workspace, manages its workforce, and controls access through organization-specific roles.

## Application stack

- Frontend: React 18, TypeScript, Vite
- API: Node.js, Express, TypeScript
- Database: PostgreSQL
- ORM: Prisma
- Hosting target: Vercel (frontend) and Render (API); PostgreSQL can run on Neon

## Local development

### Frontend
1. Install Node.js 20 or newer.
2. Copy `.env.example` to `.env.local`.
3. Set `VITE_API_URL=http://localhost:4000`.
4. Run `npm install`, then `npm run dev`.

### Backend
1. Create a PostgreSQL database and copy `backend/.env.example` to `backend/.env`.
2. Set the pooled `DATABASE_URL`, direct `DIRECT_URL` for migrations, a random `ACCESS_TOKEN_SECRET` of at least 32 characters, and `CORS_ORIGINS=http://localhost:5173`.
3. Run `cd backend && npm install && npm run db:generate && npm run db:dev -- --name init`.
4. Start the API with `npm run dev` from the backend directory.

The API health check is available at `/health`.

## Android app

The `android-app` directory contains a lightweight Android wrapper for the existing Nexora web application. It keeps the current Vercel frontend and Render API; it does not create a second backend or database.

- Android application ID: `com.nexora.workforce`
- Minimum Android version: Android 7.0 (API 24)
- The app opens the production Nexora website in a secure WebView, supports file selection and downloads, and sends external web links to the device browser.
- The app requires an internet connection to use the live workspace.
- GitHub Actions builds a debug APK when Android app files change on `main`, or when the workflow is run manually.
- Download the `Nexora-Android-debug` artifact from the **Nexora Android APK** workflow in GitHub Actions, extract the ZIP, and install `app-debug.apk`.

The debug APK is for testing and direct installation. A production release for Play Store distribution or reliable in-place upgrades needs a persistent release-signing key; do not publish the CI debug APK as a store release.

## Multi-tenant security

- A user can belong to multiple organizations through separate memberships.
- Organization-scoped API requests require an `X-Organization-Id` header.
- The API verifies that the authenticated user is a member of that organization before reading or writing tenant data.
- The server assigns the first registrant the OWNER role; clients cannot submit their own role.
- Access tokens are short-lived. Refresh tokens are random, stored only as SHA-256 hashes, rotated on use, and delivered in an HttpOnly cookie.
- Passwords are hashed with bcrypt before storage.
- Employee reads and writes are always scoped to the verified organization ID.

## SaaS foundation

- Four launch plans in KES: Free (KES 0), Starter (KES 2,499/month or KES 25,490/year), Professional (KES 7,999/month or KES 81,590/year), and Enterprise (from KES 19,999/month; negotiated annual contracts). Annual Starter and Professional billing is discounted by approximately 15%. Pricing is designed to fund hosting, storage, backups, support and maintenance before operating profit.
- Every newly registered workspace receives an active Free subscription.
- Existing workspaces are migrated to Free as grandfathered subscriptions so current employee and document usage is not unexpectedly restricted.
- Subscription and usage details are available to workspace owners and administrators. Employee and document-storage limits are enforced by the API for non-grandfathered subscriptions. Existing workspaces retain grandfathered protection.
- Prices are published in the plan catalogue. Subscription invoices support Pesapal hosted checkout (KES), Safaricom Daraja M-Pesa STK Push, and administrator-reviewed manual M-Pesa submissions. Pesapal and Daraja payments are independently verified with the provider before an invoice is marked paid or a subscription is activated. Manual M-Pesa submissions remain pending until an authorized workspace administrator verifies them. Keep each provider's credentials on the API only; do not remove Daraja or manual M-Pesa when configuring Pesapal.

## Current implementation status

Implemented application modules include:
- Multi-tenant organization registration, login, session refresh/logout, profile updates, and password changes.
- Employee directory with contact and employment details, department management, secure single-use invitations, employee account linking, and organization-specific role management.
- Direct reporting-line assignments with same-workspace manager validation, cycle prevention, manager access to their direct reports, and profile visibility of each employee's manager.
- Employee offboarding that revokes the employee's membership in the workspace and unlinks the employee record; workspace-owner accounts cannot be terminated through the directory. Terminating a manager clears their direct-report links and records that change in each affected employee's history.
- Employee lifecycle records with tenant-scoped employment change history and a probation review queue for overdue, due-soon (within 30 days), and upcoming reviews; managers see employees in departments they lead and explicitly assigned direct reports.
- Attendance recording and employee self-service check-in/check-out.
- Leave requests, employee cancellation of pending requests, manager/HR review, configurable leave policies, public holiday calendars, and leave-balance summaries.
- Workspace settings, organization-scoped audit logs, in-app leave notifications, and CSV exports.
- Compensation records with effective dates and retained salary history, restricted to workspace owners, administrators, and HR managers.
- Draft payroll runs with employee line items, manually entered gross pay and deductions, calculated net amounts, and owner/administrator approval locks.
- Kenya statutory payroll estimates for supported monthly periods from February 2026 through January 2027, with itemized employee deductions and employer contributions saved to payroll items.
- Approved payroll statements that workspace employees can view in their employee portal and print or save as PDF.

The Kenya payroll calculator is an estimate, not a statutory filing or remittance service. Its current NSSF Year 4 limits are supported through January 2027 only. NSSF Year 5 begins in February 2027; Nexora deliberately blocks estimates from that period until the official Year 5 limits are published and verified. PAYE calculations use the published KRA monthly bands and reliefs, but unusual employment arrangements, exemptions, arrears, annualization and other special cases require professional review. Payroll approval locks the run but does not initiate salary payments. Nexora does not yet file statutory returns, remit deductions, generate official tax certificates, or transfer salaries. Do not use estimates as the sole basis for statutory compliance or live payroll disbursement.

Resend-based email delivery is implemented for employee invitations, employee join verification, and configured notification workflows. Production delivery requires a verified sender domain plus `RESEND_API_KEY` and `EMAIL_FROM`. Password reset uses one-time, one-hour tokens delivered by Resend; successful resets revoke all active refresh sessions. Production recovery depends on a verified sender domain and configured Resend credentials.

## Deployment

See [the production release runbook](docs/PRODUCTION-RELEASE-RUNBOOK.md) for required environment settings, backup/migration gates, smoke tests and known limitations.

Deploy the `backend` directory as a Node web service. Build command: `npm install && npm run db:generate && npm run build`. Start command: `npm start`. Configure `DATABASE_URL`, `ACCESS_TOKEN_SECRET`, `CORS_ORIGINS`, and `NODE_ENV=production` as backend environment variables. Set the frontend `VITE_API_URL` to the deployed API origin. For Pesapal, configure `PESAPAL_ENVIRONMENT=sandbox`, `PESAPAL_CONSUMER_KEY`, `PESAPAL_CONSUMER_SECRET`, and `PESAPAL_IPN_ID` on the API. Register the public HTTPS IPN URL `https://YOUR_API_HOST/api/webhooks/pesapal` with Pesapal using GET notifications; use the returned IPN ID as `PESAPAL_IPN_ID`. Use live Pesapal credentials, the live environment, and a separately registered live IPN only after merchant approval. For Daraja, configure `MPESA_ENVIRONMENT`, `MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`, `MPESA_BUSINESS_SHORTCODE`, and `MPESA_PASSKEY`; set `MPESA_CALLBACK_URL` to `https://YOUR_API_HOST/api/webhooks/daraja`. Keep all credentials on the backend and never commit them. Sandbox testing is strongly recommended before live payment collection.

### First platform administrator setup

1. Generate a random secret of at least 32 characters (for example, with `openssl rand -hex 32`).
2. Add it to the Render API environment as `PLATFORM_ADMIN_SETUP_TOKEN` and deploy the API.
3. Sign in to Nexora using the account that should own the platform.
4. Open **Platform setup** in the sidebar and submit the setup token once. The first successful setup creates the platform administrator record in PostgreSQL; subsequent bootstrap attempts are rejected.
5. Remove `PLATFORM_ADMIN_SETUP_TOKEN` from Render after initialization and redeploy. The platform administrator record remains active; the setup endpoint will no longer be available.

Platform administration is separate from organization membership roles. The first release is read-only: it exposes aggregate platform metrics and organization/subscription records without allowing cross-tenant edits.

Do not commit environment files, database credentials, or token secrets.
