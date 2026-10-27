# Nexora monetization and workforce analytics

## Implemented on this branch
- Organization creation now creates a server-managed 14-day trial at `organizations/{organizationId}/billing/current`.
- The billing record contains `planId: trial`, `status: trialing`, `amountMinor: 0`, `currency: KES`, and a server-generated trial end date.
- Firestore permits organization managers to read billing status but denies all client-side billing writes.
- Callable `getWorkforceAnalytics` checks authentication, organization membership, and manager role, then calculates employee counts by department, today's attendance record count/late rate where matching records exist, and pending leave requests.
- `src/lib/saas-math.ts` provides typed functions for pricing discounts, revenue, profit, attendance hours and department distribution.

## Formulas
- Annual price = monthly price × 12 × (1 - discount percentage / 100).
- Monthly revenue = paying organizations × monthly subscription price.
- Profit = revenue - operating costs.
- Worked hours = (clock-out minutes - clock-in minutes - unpaid break minutes) / 60; overnight shifts wrap across midnight.
- Late rate (%) = late attendance records / today's recorded attendance × 100. This is not an absenteeism rate; scheduled shifts and attendance policy must be defined before calculating absence.

## Payment integration release gate
The trial is not a paid subscription and does not implement a live payment provider. Before charging customers, configure IntaSend using server-side secrets, validate webhook authenticity and provider-confirmed payment status, use idempotency keys, and change billing status only from trusted server code. Set approved plan prices only after calculating hosting, support, processing, tax, and operating costs. Never store API secrets in Vite variables or commit them to Git.

## Deploy and verify
1. Run `npm install` and `npm run build` in the repository root.
2. Run `npm install` and `npm run build` inside `functions/`.
3. Configure the Firebase project, Auth providers, Firestore, and Functions region outside source control.
4. Deploy with `firebase deploy --only firestore:rules,functions`.
5. Create a test organization and verify the billing trial record and 14-day end date.
6. Call `getWorkforceAnalytics` as an owner/HR manager; verify employee and attendance results against test records.
7. Verify ordinary employees cannot read billing data or call manager-only analytics.
8. Run all payment tests in a non-production project before enabling checkout.
