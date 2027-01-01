-- Enforce the approved Nexora launch seat limits.
-- Free: 10 employees; Starter: 10; Professional: 20; Enterprise: unlimited (100+).
-- Preserve plan IDs, pricing, entitlements, existing subscriptions and customer data.
UPDATE "SubscriptionPlan"
SET "maxEmployees" = CASE
  WHEN "code" = 'free' THEN 10
  WHEN "code" = 'starter' THEN 10
  WHEN "code" = 'professional' THEN 20
  WHEN "code" = 'enterprise' THEN NULL
  ELSE "maxEmployees"
END,
"updatedAt" = CURRENT_TIMESTAMP
WHERE "code" IN ('free', 'starter', 'professional', 'enterprise');
