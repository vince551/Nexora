-- Free includes basic HR document storage within its 100 MB allowance.
UPDATE "SubscriptionPlan"
SET "features" = jsonb_set(COALESCE("features", '{}'::jsonb), '{documents}', 'true'::jsonb, true),
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "code" = 'free';
