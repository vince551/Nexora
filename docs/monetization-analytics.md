# Nexora monetization and workforce analytics

## Implemented on this branch
- New organizations receive a server-managed 14-day trial at `organizations/{organizationId}/billing/current`.
- Existing organizations created before billing can use the one-time `startOrganizationTrial` callable if the owner account has not already used a trial.
- `createSubscriptionCheckout` creates a hosted IntaSend checkout using server-configured weekly/monthly/yearly KES prices.
- `intasendSubscriptionWebhook` validates the configured challenge, confirms invoice state directly with IntaSend, checks the invoice/reference/currency/amount, and activates a paid period only after verification.
- Firestore rules require a current, unexpired `trialing` or `active` subscription for employee, department, attendance, leave, review, and payroll records. Billing state is server-write-only.
- The dashboard now shows live organization analytics and has a Billing page to start a trial or open hosted checkout.
- `src/lib/saas-math.ts` provides tested calculations for discounts, revenue, profit, attendance hours and department distribution.

## Formulas
- Annual price = monthly price × 12 × (1 - discount percentage / 100).
- Monthly revenue = paying organizations × monthly subscription price.
- Profit = revenue - operating costs.
- Worked hours = (clock-out minutes - clock-in minutes - unpaid break minutes) / 60; overnight shifts wrap across midnight.
- Late rate (%) = late attendance records / today's recorded attendance × 100. This is not an absenteeism rate; scheduled shifts and attendance policy must be defined before calculating absence.

## Configure billing securely
Cloud Functions deployment requires a Firebase project on the Blaze plan; do not deploy functions until the project owner approves any potential usage charges.

Set server-side secrets with the Firebase CLI (do not commit them):
```sh
firebase functions:secrets:set INTASEND_PUBLISHABLE_KEY
firebase functions:secrets:set INTASEND_SECRET_KEY
firebase functions:secrets:set INTASEND_WEBHOOK_CHALLENGE
```

Set these non-secret environment values in the Functions runtime environment for the correct Firebase project:
- `NEXORA_APP_BASE_URL`: the canonical Nexora application URL.
- `NEXORA_PRICE_WEEKLY_KES`: approved weekly price in KSh.
- `NEXORA_PRICE_MONTHLY_KES`: approved monthly price in KSh.
- `NEXORA_PRICE_YEARLY_KES`: approved yearly price in KSh.

The checkout function refuses to start a payment if a cycle price is missing or invalid. No final prices are assumed by this code; approve prices after estimating hosting, support, payment processing, taxes, and operating costs. Ensure environment files remain untracked and never use `VITE_` prefixes for secrets.

After deploying Functions, register the deployed `intasendSubscriptionWebhook` HTTPS endpoint in IntaSend's dashboard and set the webhook challenge to the same secret. Subscribe to `collection_event`. Use IntaSend test credentials to test pending, failed, completed, mismatched-amount, invalid-challenge, and duplicate webhook deliveries before using live credentials.

## Deploy and verify
1. Run `npm install` and `npm run build` at the repository root.
2. Run `npm install` and `npm run build` inside `functions/`.
3. Configure Firebase Authentication, Firestore, Functions region, secrets, and prices.
4. Deploy to a non-production Firebase project first: `firebase deploy --only firestore:rules,functions`.
5. Create a new test organization and confirm its billing record has a 14-day period.
6. Verify that an existing organization without billing can start one trial only if the owner has not previously used it.
7. Verify that records are accessible during a valid trial, blocked after expiry, and accessible again only after a verified payment activates a paid period.
8. Test owner-only checkout, exact invoice amount/currency/reference validation, webhook idempotency, and non-owner access denial.
9. Run `npm test` and `npm run build` in the root, plus the Functions build, before promoting to production.

## Important limitations
- Payment collection is one-time per chosen billing period; automatic recurring card mandates are not implemented. Owners initiate each renewal.
- Attendance and leave analytics summarize existing records. They do not replace a complete clock-in/out, leave approval, or legally compliant payroll workflow.
- Existing organizations without a billing record will be unable to access gated HR records until an authorized owner starts their one-time trial or the organization receives an active paid subscription. Test this migration carefully before deploying rules to production.
