# Nexora

**People, moving forward.** Nexora is a multi-tenant employee management SaaS: any company can register, create its own private workspace, and manage people and day-to-day HR operations.

## Product foundation

- Organization registration and email/password authentication
- Trusted Cloud Function creates the organization and first owner
- Organization-scoped employee data using a required `organizationId`
- Firestore Security Rules for tenant boundaries and role-based access
- Responsive HR dashboard with workforce charts, department distribution, employee search, and attendance/leave summaries
- Firebase Hosting configuration for SPA routes

## Stack

- React 18 + TypeScript + Vite
- Firebase Authentication, Cloud Firestore, Cloud Functions (Node.js 20), Firebase Hosting
- Recharts and Lucide React

## Run locally

1. Install Node.js 20 or newer.
2. Copy `.env.example` to `.env.local` and add the Firebase web app configuration.
3. In Firebase Console, create a project and a Web App. Enable **Authentication → Email/Password** and create a **Cloud Firestore** database.
4. Install dependencies and start the web app:

   ```bash
   npm install
   npm run dev
   ```

5. Deploy backend dependencies and rules:

   ```bash
   cd functions && npm install && npm run build && cd ..
   npx firebase-tools login
   npx firebase-tools use YOUR_FIREBASE_PROJECT_ID
   npx firebase-tools deploy --only functions,firestore:rules
   ```

6. Add the same `VITE_FIREBASE_*` variables to your hosting provider and run `npm run build`.

## Multi-tenant security model

- A signed-in user has a server-created `users/{uid}` profile containing their organization ID and role.
- Every organization-owned record includes `organizationId`; reads must be scoped by it.
- `createOrganization` is a trusted callable Cloud Function. It creates the organization, membership, and owner profile in one Firestore batch. The browser cannot assign itself an owner role by writing a profile.
- Organization members and role grants are not writable from the client. Employee writes are limited to organization managers. Leave requests are scoped to the organization and the requesting employee.
- Payroll is a data module placeholder only; statutory calculations, approvals, and payslip generation must be implemented and reviewed for each supported jurisdiction before production use.

## Important production checklist

- Configure Firebase App Check and enforce it for callable functions before public launch.
- Add email verification, password reset, account deletion, rate limits, and a secure invitation/employee onboarding flow.
- Add automated Firestore Rules tests and emulator integration tests before storing real employee data.
- Set up monitoring, backups, retention policies, privacy notices, and a data-processing agreement.
- Never commit Firebase service-account keys or production secrets.

## Current scope

The dashboard uses sample metrics until a Firebase organization profile exists. The organization registration flow requires a deployed `createOrganization` callable function. Some dashboard modules are presentation scaffolding and should not be treated as finished HR workflows until their CRUD screens and security tests are complete.

## License

All rights reserved unless a license is added by the repository owner.
