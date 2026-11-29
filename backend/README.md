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

## Security and current limitations

- Passwords are hashed with bcrypt.
- Access tokens are short-lived; refresh tokens are rotated and stored as hashes in the database. The refresh cookie is HttpOnly.
- Organization membership and role checks are enforced by the API.
- Document uploads are size-limited and checked against supported file signatures.
- Email notification preferences are stored, but an email delivery provider and scheduled weekly digest worker are not configured.
- Payroll entries are manually entered. Statutory tax calculations, bank payments and payroll disbursements are not implemented.
- Automated integration tests for tenant isolation and role permissions should be added before a broad production rollout.
