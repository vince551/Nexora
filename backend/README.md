# Nexora API

Express + TypeScript API backed by PostgreSQL and Prisma.

## Local setup

```sh
npm install
cp .env.example .env
# Configure pooled DATABASE_URL, direct DIRECT_URL, and ACCESS_TOKEN_SECRET
npm run db:generate
npm run db:dev -- --name init
npm run dev
```

## Routes

- `GET /health`
- `POST /api/auth/register`
- `POST /api/auth/login`
- `POST /api/auth/refresh`
- `POST /api/auth/logout`
- `GET /api/auth/me`
- `GET /api/employees` (Bearer token + X-Organization-Id)
- `POST /api/employees` (OWNER, ADMIN, or HR_MANAGER)

The refresh token is kept in an HttpOnly cookie. The short-lived access token stays in frontend memory. Tenant routes check the authenticated user's membership server-side; never accept a tenant ID from the request body as proof of access.

For production, configure a strict comma-separated CORS allowlist, HTTPS, database backups, monitoring, email verification, password recovery, invitation flows, and automated tenant-isolation tests.
