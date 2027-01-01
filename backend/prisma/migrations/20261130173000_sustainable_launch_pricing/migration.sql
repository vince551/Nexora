-- Adjust launch prices to fund ongoing hosting, storage, backups, support and maintenance,
-- while leaving room for operating profit. Existing subscription links and customer data are untouched.

UPDATE "SubscriptionPlan"
SET
  "monthlyPrice" = 0,
  "yearlyPrice" = 0,
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "code" = 'free';

UPDATE "SubscriptionPlan"
SET
  "monthlyPrice" = 2499,
  "yearlyPrice" = 25490,
  "currency" = 'KES',
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "code" = 'starter';

UPDATE "SubscriptionPlan"
SET
  "monthlyPrice" = 7999,
  "yearlyPrice" = 81590,
  "currency" = 'KES',
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "code" = 'professional';

UPDATE "SubscriptionPlan"
SET
  "monthlyPrice" = 19999,
  "yearlyPrice" = NULL,
  "currency" = 'KES',
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "code" = 'enterprise';
