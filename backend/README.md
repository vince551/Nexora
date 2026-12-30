# Nexora API

Multi-tenant employee management API built with Express, TypeScript, PostgreSQL and Prisma.

## Local setup

1. Install dependencies:
   ```sh
   npm install
   ```
2. Copy `.env.example` to `.env` and configure:
   - `DATABASE_URL`: pooled PostgreSQL connection string
   - `DIRECT_URL`: direct PostgreSQL connection string for Prisma migrations
   - `ACCESS_TOKEN_SECRET`: random secret of at least 32 characters
   - `CORS_ORIGINS`: comma-separated frontend origin allowlist
- `RESEND_API_KEY`: optional Resend API key for transactional workspace email notifications
- `EMAIL_FROM`: sender identity on a domain verified with Resend; email delivery stays disabled until both values are configured
3. Generate Prisma Client and apply the committed migrations:
   ```sh
   npm run db:generate
   npm run db:migrate
   ```
4. Start the development server:
   ```sh
   npm run dev
   ```

Use `npm run db:dev -- --name <migration-name>` only when creating a new migration during development. Do not use it as the normal setup command for an existing checkout.

## Production

- Build: `npm run db:generate && npm run build`
- Start: `npm start` (runs `prisma migrate deploy` before starting the API)
- Configure HTTPS, a strict CORS allowlist, database backups, monitoring and a secret `ACCESS_TOKEN_SECRET`.
- Configure the Render health-check path as `/health`.
- Review and apply database migrations only after verifying the target database and backup.

## API areas

All organization-scoped endpoints require a Bearer access token and `X-Organization-Id`. The API verifies that the authenticated user has a membership in that organization; a client-supplied organization ID is never treated as proof of access.

- Authentication, registration, login, refresh, logout, profile and password management
- Employee directory, account invitations and organization-specific roles
- Departments, attendance and attendance corrections
- Leave requests, leave policies, public holidays and leave balances
- Compensation history and manually prepared payroll runs/statements
- Employee document vault and expiry tracking
- Performance goals and reviews
- Onboarding and offboarding checklists
- Company asset inventory, assignments and returns
- Notifications, workspace settings and audit logs

## Subscription payment providers

Nexora supports Pesapal hosted checkout, Safaricom Daraja M-Pesa STK Push, and manual M-Pesa payment submissions. Keep all provider credentials on the API; never commit them or expose them to the frontend.

### Pesapal API 3.0

Configure these backend environment variables:

- `PESAPAL_ENVIRONMENT`: `sandbox` (default) or `production` after merchant approval.
- `PESAPAL_CONSUMER_KEY` and `PESAPAL_CONSUMER_SECRET`: credentials issued for the matching environment.
- `PESAPAL_IPN_ID`: ID returned when registering Nexora's IPN URL with Pesapal.

Register `https://YOUR_API_HOST/api/webhooks/pesapal` with Pesapal using GET notifications. The IPN is a notification, not proof of payment: Nexora independently queries transaction status and only settles an invoice when Pesapal reports completed status and the tracking ID, merchant reference, amount and currency match. Owners and administrators can reconcile an unresolved checkout from the invoice list. Sandbox testing is strongly recommended before live collection; use separate live credentials and a separately registered live IPN after approval.

### Safaricom Daraja M-Pesa

Configure `MPESA_ENVIRONMENT`, `MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`, `MPESA_BUSINESS_SHORTCODE`, and `MPESA_PASSKEY`. Set `MPESA_CALLBACK_URL` to the public HTTPS URL ending in `/api/webhooks/daraja`. Keep sandbox credentials paired with `MPESA_ENVIRONMENT=sandbox`; use production only after Safaricom approval. A payment is marked successful only after the Daraja callback is checked against a Daraja STK query and the invoice amount, phone number and checkout reference are validated.

### Manual M-Pesa (initial customer payment option)

Set `NEXORA_MPESA_RECEIVE_NUMBER` to the Kenyan personal M-Pesa number that receives Nexora subscription transfers. Configure it privately in the backend deployment environment; never commit a real phone number or expose it in frontend source. The billing screen displays the configured number and invoice amount, then accepts the customer's M-Pesa confirmation code.

A submitted code creates a pending payment only. An authorized Nexora platform administrator must independently check the incoming transaction in the receiving M-Pesa account and record the exact amount/reference before the invoice is settled and the subscription is activated. Reject mismatches or unverifiable submissions. Do not activate access based only on a customer-entered code, SMS screenshot, or verbal claim. Keep this as a temporary collection method and move to a business Till/Paybill or approved automatic provider integration as soon as available.

${anchor}

The CI API job provisions a disposable PostgreSQL 16 service, runs `prisma migrate deploy`, builds the API, and executes `npm test`. The tests create isolated organizations and verify that membership is required for workspace access, cross-organization employee-linked records are rejected at the database layer, asset assignments cannot cross tenant boundaries, approved payroll runs are immutable, duplicate active asset assignments are blocked, return states are persisted, and employee roles cannot register company assets.

For local execution, configure the test database in the environment, then run:

```sh
npm run db:generate
npm run db:migrate
npm run build
npm test
```

Use a dedicated disposable test database. Never point integration tests at the production database.

## Tenant integrity migration

The migration `20261129250000_tenant_composite_foreign_keys` adds PostgreSQL-enforced organization/employee and organization/asset constraints. It also validates department heads and payroll item ownership with database triggers. Payroll item writes are serialized against approval, and approved payroll items cannot be inserted, updated or directly deleted.

These additional database constraints are intentionally managed in the committed SQL migration. Do not remove them when creating future schema migrations. Before applying this migration to an existing database, run the read-only queries in `prisma/tenant-integrity-preflight.sql`. Review the Prisma migration history first; every tenant-mismatch query must return zero rows. The migration itself repeats the checks and aborts if it finds a cross-organization relationship.

Never apply the production migration until a restorable Neon backup or restore point has been confirmed and the production migration history has been reviewed.

## Security and current limitations

- Passwords are hashed with bcrypt.
- Access tokens are short-lived; refresh tokens are rotated and stored as hashes in the database. Each login creates a refresh-token family. Reuse of a revoked token revokes active descendants in that family. The refresh cookie is HttpOnly, Secure in production, and scoped to `/api/auth`.
- Refresh-token replay detection is intentionally fail-closed. The frontend coalesces refreshes within a tab and uses the Web Locks API to serialize refresh-token rotation across tabs on browsers that support it. Browsers without Web Locks fall back to per-tab coordination.
- Organization membership and role checks are enforced by the API.
- Document uploads are size-limited, checked against supported file signatures, and scanned through the ClamAV INSTREAM protocol when `CLAMAV_HOST` is configured. Infected files are rejected; scanner outages fail the upload safely. Set `REQUIRE_DOCUMENT_MALWARE_SCAN=true` to reject uploads when no scanner is configured. Without a scanner, uploads retain the existing signature-validation behavior.
- Workspace event notifications and employee account invitations can be delivered through Resend when `RESEND_API_KEY` and a verified `EMAIL_FROM` are configured. The workspace email toggle and event-category preferences are enforced for event notifications. If the provider is not configured, invitation links remain available in the API response and email is skipped; delivery failures are logged and do not block the underlying HR action. Weekly HR summaries are generated by `npm run weekly:summary` for organizations that opt in using the existing `weeklySummary` setting. The worker sends to workspace owners, admins and HR managers, and records successful sends to avoid duplicate weekly messages. A Render Cron Job must be configured to run it every Monday at 08:00 East Africa Time (05:00 UTC); it requires the API's `DATABASE_URL`, `RESEND_API_KEY`, `EMAIL_FROM`, and `FRONTEND_URL` environment values.
- Payroll entries are manually entered. Statutory tax calculations, bank payments and payroll disbursements are not implemented.
- CI provisions a clean PostgreSQL 16 database, applies every committed migration, builds the API, and runs API integration tests for cross-tenant access, asset assignment boundaries, and role permissions.
