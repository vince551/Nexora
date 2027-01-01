-- Ensure every launch plan exposes explicit payroll and performance entitlements.
-- Update JSON feature flags in place; plan IDs and subscription relationships are unchanged.

UPDATE "SubscriptionPlan"
SET "features" = jsonb_set(
  jsonb_set(COALESCE("features", '{}'::jsonb), '{payroll}', '"basic_manual"'::jsonb, true),
  '{performance}', '"none"'::jsonb, true
), "updatedAt" = CURRENT_TIMESTAMP
WHERE "code" = 'free';

UPDATE "SubscriptionPlan"
SET "features" = jsonb_set(
  jsonb_set(COALESCE("features", '{}'::jsonb), '{payroll}', '"basic_manual"'::jsonb, true),
  '{performance}', '"basic"'::jsonb, true
), "updatedAt" = CURRENT_TIMESTAMP
WHERE "code" = 'starter';

UPDATE "SubscriptionPlan"
SET "features" = jsonb_set(
  jsonb_set(COALESCE("features", '{}'::jsonb), '{payroll}', '"advanced"'::jsonb, true),
  '{performance}', '"advanced"'::jsonb, true
), "updatedAt" = CURRENT_TIMESTAMP
WHERE "code" IN ('professional', 'enterprise');
