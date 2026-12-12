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

## Safaricom Daraja M-Pesa billing

Nexora uses Safaricom Daraja STK Push for Kenyan subscription invoices. Configure these Render environment variables without committing their values:

- `MPESA_ENVIRONMENT`: `sandbox` for testing (default) or `production` after Safaricom production approval.
- `MPESA_CONSUMER_KEY` and `MPESA_CONSUMER_SECRET`: Daraja app credentials.
- `MPESA_BUSINESS_SHORTCODE` and `MPESA_PASSKEY`: STK Push business credentials.
- `MPESA_CALLBACK_URL`: public HTTPS URL ending in `/api/webhooks/daraja`. If omitted, Nexora uses `PUBLIC_API_URL` (or the current Render API URL) plus that route.

Keep sandbox credentials paired with `MPESA_ENVIRONMENT=sandbox`. Do not switch to production until Safaricom has approved the shortcode and production credentials have been installed. Legacy payment-provider initiation and webhook routes have been removed; close any unpaid invoice from the retired provider before creating a new Daraja invoice. A payment is marked successful only after the Daraja callback is checked against a Daraja STK query and the invoice amount, phone number and checkout reference are validated. Owners can reconcile an unresolved attempt from the invoice list; they must not initiate another STK prompt while one is pending.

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
