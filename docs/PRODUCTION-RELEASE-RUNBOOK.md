# Nexora production release and operations runbook

This runbook reflects the release merged to `main` on 31 December 2026 and deployed to production on 1 January 2027.

## Current release status

- Repository: `vince551/Nexora`
- Production branch: `main`
- Release commit: `902373a8ad8f5b75e64fd512d468699acce37179`
- Frontend: https://nexora-8i26.vercel.app
- API: https://nexora-api-hs9r.onrender.com
- Vercel production deployment for this commit: READY.
- Render API deployment for this commit: LIVE.
- GitHub CI for this commit: successful.
- The eight EMS Prisma migrations below are already recorded as successfully applied in production. Do not run them again.
- Neon snapshot `pre-nexora-ems-release-2026-12-31` was created on 31 December 2026 at approximately 20:42 UTC. The eight migrations completed around 20:38 UTC, so the snapshot is post-migration, not a pre-migration backup.
- The snapshot was restored to isolated branch `nexora-recovery-validation-2027-01-01` (branch ID `br-blue-voice-be8zrqfx`). The restored database connected successfully, exposed the expected core tables and contained 58 successfully applied migrations at the snapshot timestamp. It is a verified restore test, but it predates the latest production data and is not the current pre-release backup.
- A schema-only Neon branch `nexora-ems-migration-check` exists for isolated checks. It is not a production data backup or rollback.
- Resend domain `nexorastaff.co.ke` is verified with sending enabled. The Render API service exposes the `RESEND_API_KEY` and `EMAIL_FROM` variable names; secret values are not readable through the environment-variable audit. Run a controlled transactional-email delivery check after the release before treating email delivery as production-verified.
- The Recruitment 2.0 migration `20270101170000_recruitment_verification_and_salary` is the only additional schema migration approved for the current release, following the user's explicit instruction on 2 January 2027 to finish the outstanding Nexora work. It must still be applied only through the normal Render API startup migration command after the reviewed release is merged.

## Recruitment 2.0 recovery preparation (2 January 2027)

- The existing manual snapshot `pre-nexora-ems-release-2026-12-31` was restored to an isolated Neon branch and verified to connect, contain the expected Prisma migration history, and include the core organization, job and application tables. It predates the latest production data and is not the current pre-release backup.
- Neon rejected a new snapshot because the project snapshot limit had been reached. The existing snapshot was preserved.
- A current full-data Neon branch clone was created from production immediately before the Recruitment 2.0 migration: `nexora-pre-recruitment-release-backup-2027-01-02` (branch ID `br-shy-rain-bet6lv5g`, parent LSN `0/4294E38`). Do not modify this branch.
- A child branch, `nexora-backup-restore-check-2027-01-02` (branch ID `br-polished-king-bewgck30`), was created from that backup branch and verified. Production, backup and restore-check branches each contained 7 organizations, 2 job openings, 1 application and 60 successfully applied Prisma migrations at the time of verification.
- Branch protection is unavailable on the current Neon plan. Keep the backup branch untouched; it is a branch clone, not a Neon snapshot. The restore-check child is scheduled to expire on 30 January 2027.
- The migration was also executed successfully on a separate isolated clone of current production data. Existing records remained intact; all 7 organizations received `NOT_SUBMITTED`, and both existing jobs received `ON_SITE` / `KES` defaults with null salary bounds.

- No additional production schema migration is authorized by this runbook beyond the single Recruitment 2.0 migration explicitly approved above. Any later schema change requires separate review and approval.

## Environment configuration

Keep secrets on the API only; never put them in frontend variables, GitHub commits, screenshots, or chat.

Required backend settings:
- `NODE_ENV=production`
- `DATABASE_URL`: production PostgreSQL pooled connection string
- `DIRECT_URL`: direct PostgreSQL connection string for Prisma migrations
- `ACCESS_TOKEN_SECRET`: unique random secret of at least 32 characters
- `FRONTEND_URL`: exact canonical frontend origin
- `CORS_ORIGINS`: comma-separated exact allowed frontend origins
- `RESEND_API_KEY` and `EMAIL_FROM`: currently missing; configure only after a sender domain is verified in Resend.

Optional payment settings:
- Daraja: `MPESA_ENVIRONMENT`, `MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`, `MPESA_BUSINESS_SHORTCODE`, `MPESA_PASSKEY`, and `MPESA_CALLBACK_URL`.
- Pesapal: `PESAPAL_ENVIRONMENT`, `PESAPAL_CONSUMER_KEY`, `PESAPAL_CONSUMER_SECRET`, and `PESAPAL_IPN_ID`.

Optional malware scanning:
- `CLAMAV_HOST`, `CLAMAV_PORT`, and `REQUIRE_DOCUMENT_MALWARE_SCAN`. Only require scans when a reachable ClamAV service is configured.

Frontend:
- `VITE_API_URL` must point to the production API origin. This key is configured in Vercel; confirm its value in the dashboard before changing environments.

## Immediate post-release checks

1. Open the production frontend and verify sign-in, organization selection, and navigation on desktop and mobile.
2. Confirm API health at `/health` and verify database connectivity from the health response.
3. Run controlled smoke tests for owner login, employee login, organization isolation, employee join approval, attendance, leave, payroll read/approval, payment reconciliation, notifications, and offboarding access revocation.
4. Review Render application/request logs and Vercel runtime/request errors after real smoke-test traffic. A successful build alone does not prove runtime correctness.
5. Confirm payment providers are in the intended sandbox/live environment and callbacks/IPNs are registered against the correct API URL.
6. Configure production email only after the sender domain is active and verified.

## Already-applied EMS migrations

Do not replay these production migrations:
- `20261231120000_employee_profile_foundation`
- `20261231150000_employee_history`
- `20261231180000_employee_reporting_manager`
- `20261231183000_probation_review_workflow`
- `20261231190000_recruitment_hire_conversion`
- `20261231193000_payroll_payment_reconciliation`
- `20261231210000_employee_self_join_approval`
- `20261231223000_password_reset_tokens`

## Recovery validation and future schema changes

1. Keep the existing snapshot until its stated expiry, 30 January 2027.
2. Validate recovery by restoring the snapshot to an isolated Neon branch or separate test project. Never overwrite production for a restore test.
3. Confirm the restored database connects and contains expected tables and migration history. Record the restore result and snapshot ID.
4. Take a fresh backup before any future schema-changing release. Confirm its creation time relative to the migration and verify restoration before relying on it.
5. For future migrations, review destructive changes, locks, indexes, defaults, and data backfills; test against an isolated production-like database; and obtain explicit release approval.
6. Use the direct database connection and migration command only for newly reviewed migrations. Never rerun already-applied migrations or treat a schema-only branch as a data backup.
7. Do not blindly roll back database schema migrations. Prefer a reviewed forward fix or a verified restore plan.

## Product limitations

- Kenya payroll estimates are not statutory filing, remittance, or salary-transfer services.
- The current NSSF Year 4 schedule is supported through January 2027 only. Do not run estimates from February 2027 until official Year 5 limits are verified and implemented.
- Payroll payment reconciliation records externally completed payments; it does not transfer salaries.
- Password recovery uses one-hour, single-use tokens and revokes existing refresh sessions. Production email delivery requires a verified Resend sender domain and configured credentials.
- Email delivery is implemented for supported workflows, but production delivery is not ready until Resend is configured.
- Optional document malware scanning is not active unless ClamAV is configured.

## Go/no-go rule

Do not apply future production migrations while CI is failing, changes are unreviewed, or backup restoration is unverified. Do not claim email delivery is production-ready until the sender domain is verified and test messages succeed. Green CI and successful deployment do not prove real user workflows, DNS, payment callbacks, or recovery readiness.
