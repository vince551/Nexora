CREATE TYPE "SubscriptionStatus" AS ENUM ('ACTIVE', 'TRIALING', 'PAST_DUE', 'CANCELED', 'EXPIRED');
CREATE TYPE "BillingInterval" AS ENUM ('MONTHLY', 'YEARLY');

CREATE TABLE "SubscriptionPlan" (
  "id" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "monthlyPrice" DECIMAL(12,2),
  "yearlyPrice" DECIMAL(12,2),
  "currency" TEXT NOT NULL DEFAULT 'KES',
  "maxEmployees" INTEGER,
  "maxStorageMb" INTEGER,
  "features" JSONB NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SubscriptionPlan_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "OrganizationSubscription" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "planId" TEXT NOT NULL,
  "status" "SubscriptionStatus" NOT NULL DEFAULT 'ACTIVE',
  "billingInterval" "BillingInterval" NOT NULL DEFAULT 'MONTHLY',
  "isGrandfathered" BOOLEAN NOT NULL DEFAULT false,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "currentPeriodStart" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "currentPeriodEnd" TIMESTAMP(3),
  "trialEndsAt" TIMESTAMP(3),
  "canceledAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "OrganizationSubscription_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SubscriptionPlan_code_key" ON "SubscriptionPlan"("code");
CREATE INDEX "SubscriptionPlan_isActive_sortOrder_idx" ON "SubscriptionPlan"("isActive", "sortOrder");
CREATE UNIQUE INDEX "OrganizationSubscription_organizationId_key" ON "OrganizationSubscription"("organizationId");
CREATE INDEX "OrganizationSubscription_planId_status_idx" ON "OrganizationSubscription"("planId", "status");

ALTER TABLE "OrganizationSubscription"
  ADD CONSTRAINT "OrganizationSubscription_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OrganizationSubscription"
  ADD CONSTRAINT "OrganizationSubscription_planId_fkey"
  FOREIGN KEY ("planId") REFERENCES "SubscriptionPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

INSERT INTO "SubscriptionPlan" ("id", "code", "name", "description", "monthlyPrice", "yearlyPrice", "currency", "maxEmployees", "maxStorageMb", "features", "sortOrder", "updatedAt") VALUES
('plan_free', 'free', 'Free', 'Essential workforce management for small teams.', 0, 0, 'KES', 10, 100, '{"attendance":"basic","leave":"basic","payroll":"manual","performance":"none","recruitment":false,"automation":false,"aiAnalytics":false,"advancedSecurity":false,"apiAccess":false}'::jsonb, 0, CURRENT_TIMESTAMP),
('plan_starter', 'starter', 'Starter', 'More capacity for growing businesses.', NULL, NULL, 'KES', 50, 1024, '{"attendance":"advanced","leave":"advanced","payroll":"manual","performance":"basic","recruitment":false,"automation":"basic","aiAnalytics":false,"advancedSecurity":false,"apiAccess":false}'::jsonb, 1, CURRENT_TIMESTAMP),
('plan_business', 'business', 'Business', 'Advanced workforce operations and automation.', NULL, NULL, 'KES', 250, 10240, '{"attendance":"advanced","leave":"advanced","payroll":"advanced","performance":"advanced","recruitment":true,"automation":"advanced","aiAnalytics":true,"advancedSecurity":"basic","apiAccess":"basic"}'::jsonb, 2, CURRENT_TIMESTAMP),
('plan_enterprise', 'enterprise', 'Enterprise', 'Configurable workforce operations for large organizations.', NULL, NULL, 'KES', NULL, NULL, '{"attendance":"advanced","leave":"advanced","payroll":"advanced","performance":"advanced","recruitment":true,"automation":"advanced","aiAnalytics":true,"advancedSecurity":"advanced","apiAccess":"advanced"}'::jsonb, 3, CURRENT_TIMESTAMP);

INSERT INTO "OrganizationSubscription" ("id", "organizationId", "planId", "status", "billingInterval", "isGrandfathered", "startedAt", "currentPeriodStart", "createdAt", "updatedAt")
SELECT 'legacy_' || md5(o."id" || clock_timestamp()::text || random()::text),
       o."id", 'plan_free', 'ACTIVE', 'MONTHLY', true,
       CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Organization" o
ON CONFLICT ("organizationId") DO NOTHING;
