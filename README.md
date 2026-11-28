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

## Current implementation status

The Express API foundation includes registration, login, refresh/logout, account profile, organization memberships, employee listing and employee creation. Dashboard authentication and employee data access are being migrated from Firebase to this API.

Attendance, leave management, payroll, invitations, email verification, password reset, and complete employee lifecycle workflows still require implementation and testing. Payroll must not be used for real payments until jurisdiction-specific statutory rules and approvals have been reviewed.

## Deployment

Deploy the `backend` directory as a Node web service. Build command: `npm install && npm run db:generate && npm run build`. Start command: `npm start`. Configure `DATABASE_URL`, `ACCESS_TOKEN_SECRET`, `CORS_ORIGINS`, and `NODE_ENV=production` as backend environment variables. Set the frontend `VITE_API_URL` to the deployed API origin.

Do not commit environment files, database credentials, or token secrets.
