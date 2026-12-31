# Nexora production release runbook

This runbook is for the EMS completion branch. It is deliberately a release checklist, not permission to deploy or migrate production.

## Current release status

- Feature branch: `ems-completion`
- Production branch: `main` (must remain unchanged until an approved release)
- Frontend target: `https://nexora-8i26.vercel.app`
- API target: `https://nexora-api-hs9r.onrender.com`
- Draft review PR: https://github.com/vince551/Nexora/pull/66
- CI must pass on the exact final feature-branch commit before release.
- No production database migration is authorized by this document.

## Required backend environment

Set these on the API service, never in frontend variables or committed files:

- `NODE_ENV=production`
- `DATABASE_URL`: production PostgreSQL pooled connection string
- `DIRECT_URL`: direct PostgreSQL connection string for Prisma migrations
- `ACCESS_TOKEN_SECRET`: unique random secret of at least 32 characters
- `FRONTEND_URL`: exact canonical frontend origin
- `CORS_ORIGINS`: comma-separated exact allowed frontend origins
- `RESEND_API_KEY`: Resend API key
- `EMAIL_FROM`: sender using a domain verified in Resend
- `MPESA_ENVIRONMENT`, `MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`, `MPESA_BUSINESS_SHORTCODE`, `MPESA_PASSKEY`, `MPESA_CALLBACK_URL`: only if Daraja checkout is being enabled
- `PESAPAL_ENVIRONMENT`, `PESAPAL_CONSUMER_KEY`, `PESAPAL_CONSUMER_SECRET`, `PESAPAL_IPN_ID`: only if Pesapal checkout is being enabled
- `CLAMAV_HOST`, `CLAMAV_PORT`, `REQUIRE_DOCUMENT_MALWARE_SCAN`: configure a reachable ClamAV service before requiring scans.

The frontend needs `VITE_API_URL` set to the API origin at build time.

Never copy production secrets into GitHub Actions logs, source files, screenshots, or chat.

## Pre-release gates

1. Confirm CI API and web jobs pass on the exact release commit, including npm audit, Prisma generation/migrations, backend build/integration tests, frontend typecheck/lint/tests/build.
2. Review the full feature-branch diff against the original production base and resolve all review comments.
3. Verify production email sender-domain DNS and Resend status. Send test invitations and employee verification emails to controlled test inboxes.
4. Verify frontend origin, API CORS allowlist, HTTPS, refresh-cookie behavior, and browser login on desktop and mobile.
5. Take and verify a restorable PostgreSQL backup. Record the backup identifier and restore procedure.
6. Review every unapplied Prisma migration in order. Confirm destructive changes, locks, indexes, defaults and data backfills. Test migrations against a recent production-like copy.
7. Confirm payment providers are in the intended sandbox/live environment and callbacks/IPNs are registered against the correct API URL.
8. Confirm monitoring, error reporting, database connection limits, storage capacity and support contacts are ready.

## Database migration and deployment sequence

Only after explicit release approval:

1. Freeze schema-changing work and record the exact release commit.
2. Take a fresh production database backup and verify it can be restored.
3. Apply reviewed Prisma migrations using the direct database connection and `npm run db:migrate` from `backend`.
4. Deploy the API from the approved commit and verify `/health` reports database connectivity.
5. Build and deploy the frontend with the matching API origin.
6. Run smoke tests for owner login, employee login, organization isolation, employee invitation/join approval, attendance, leave, payroll read/approval, payment reconciliation, notifications and offboarding access revocation.
7. Monitor API logs, database errors, email delivery, payment callbacks and client errors before declaring release complete.
8. If a regression occurs, follow the rollback plan. Do not blindly roll back database schema migrations; restore or use a reviewed forward-fix based on the migration's compatibility.

## Known product limitations that must be disclosed

- Kenya payroll estimates are not statutory filing, remittance or salary-transfer services.
- The current NSSF Year 4 schedule is intentionally limited to February 2026 through January 2027. Do not run estimates from February 2027 until official Year 5 limits are verified and implemented.
- Payroll payment reconciliation records externally completed payments; it does not transfer salaries.
- Password recovery uses one-hour, single-use tokens and revokes existing refresh sessions. It requires a verified Resend sender domain and production email credentials.
- Email delivery is implemented through Resend for supported workflows, but production delivery depends on valid credentials and a verified sender domain.
- Optional document malware scanning is not active unless ClamAV is configured. Do not claim files are malware-scanned when it is unavailable.

## Go/no-go rule

Do not release while any required CI check is failing or pending, a production backup is unverified, production email/domain settings are unverified, or a migration has not been reviewed. A green CI run alone is not proof that production configuration, payment-provider callbacks, DNS or real user workflows are working.
