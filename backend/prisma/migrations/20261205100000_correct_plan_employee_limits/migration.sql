-- Align the launch employee-seat limits with the approved Nexora pricing model.
-- Free: 10, Starter: 10, Professional: 20, Enterprise: unlimited.
-- Preserve plan IDs, pricing, storage allowances, feature entitlements and subscriptions.
-- Legacy/grandfathered workspace enforcement remains governed by isGrandfathered.

UPDATE "SubscriptionPlan"
SET "maxEmployees" = 10,
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "code" = 'starter';

UPDATE "SubscriptionPlan"
SET "maxEmployees" = 20,
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "code" = 'professional';
