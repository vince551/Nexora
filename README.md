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
- Prices are published in the plan catalogue. Subscription invoices are collected through Paystack M-Pesa STK Push (KES); paid-plan activation occurs only after a signed Paystack webhook or server-side transaction verification confirms the exact invoice amount, currency, and reference. The API also retains the existing Safaricom Daraja and legacy IntaSend initiation paths for controlled testing and reconciliation.

## Current implementation status

Implemented application modules include:
- Multi-tenant organization registration, login, session refresh/logout, profile updates, and password changes.
- Employee directory, department management, secure single-use invitations, employee account linking, and organization-specific role management.
- Employee offboarding that revokes the employee's membership in the workspace and unlinks the employee record; workspace-owner accounts cannot be terminated through the directory.
- Attendance recording and employee self-service check-in/check-out.
- Leave requests, employee cancellation of pending requests, manager/HR review, configurable leave policies, public holiday calendars, and leave-balance summaries.
- Workspace settings, organization-scoped audit logs, in-app leave notifications, and CSV exports.
- Compensation records with effective dates and retained salary history, restricted to workspace owners, administrators, and HR managers.
- Draft payroll runs with employee line items, manually entered gross pay and deductions, calculated net amounts, and owner/administrator approval locks.

The payroll workspace supports manual draft preparation and approval only. Net pay is calculated as entered gross pay minus manually entered deductions. Nexora does not yet calculate PAYE, NSSF, SHIF, housing levy, statutory contributions, payslips, or salary payments. Do not use draft runs as a live payroll or payment system until jurisdiction-specific statutory rules, policy configuration, approvals, payslip generation, and payment controls have been implemented and reviewed.

Email delivery, email verification, password reset, and automated notification delivery still require an email provider integration.

## Deployment

Deploy the `backend` directory as a Node web service. Build command: `npm install && npm run db:generate && npm run build`. Start command: `npm start`. Configure `DATABASE_URL`, `ACCESS_TOKEN_SECRET`, `CORS_ORIGINS`, and `NODE_ENV=production` as backend environment variables. Set the frontend `VITE_API_URL` to the deployed API origin. Configure `PAYSTACK_SECRET_KEY` and `PAYSTACK_WEBHOOK_SECRET` on the API using your Paystack test secret key (`sk_test_...`) and test webhook signing secret (`whsec_...`); never place either secret in frontend variables or commit them to Git. Generate the webhook signing secret under Developers → API configuration → Webhook signing secret. Nexora verifies the timestamped `Paystack-Signature` header (and supports the legacy `X-Paystack-Signature` during transition). Register `https://YOUR_API_HOST/api/webhooks/paystack` as the Paystack webhook URL. Paystack's Kenya M-Pesa integration uses the Charge API with `currency: KES` and `mobile_money.provider: mpesa`; customers must approve the STK prompt, and Nexora activates a subscription only after Paystack verification. Switch to a live secret only after business onboarding, webhook testing, and explicit production approval.

### First platform administrator setup

1. Generate a random secret of at least 32 characters (for example, with `openssl rand -hex 32`).
2. Add it to the Render API environment as `PLATFORM_ADMIN_SETUP_TOKEN` and deploy the API.
3. Sign in to Nexora using the account that should own the platform.
4. Open **Platform setup** in the sidebar and submit the setup token once. The first successful setup creates the platform administrator record in PostgreSQL; subsequent bootstrap attempts are rejected.
5. Remove `PLATFORM_ADMIN_SETUP_TOKEN` from Render after initialization and redeploy. The platform administrator record remains active; the setup endpoint will no longer be available.

Platform administration is separate from organization membership roles. The first release is read-only: it exposes aggregate platform metrics and organization/subscription records without allowing cross-tenant edits.

Do not commit environment files, database credentials, or token secrets.
