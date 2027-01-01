-- Bind each invoice to the exact plan and billing interval that produced its price.
ALTER TABLE "Invoice" ADD COLUMN "planId" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "billingInterval" "BillingInterval";

UPDATE "Invoice" AS invoice
SET "planId" = subscription."planId",
    "billingInterval" = subscription."billingInterval"
FROM "OrganizationSubscription" AS subscription
WHERE invoice."subscriptionId" = subscription."id";

ALTER TABLE "Invoice" ALTER COLUMN "planId" SET NOT NULL;
ALTER TABLE "Invoice" ALTER COLUMN "billingInterval" SET NOT NULL;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_planId_fkey"
  FOREIGN KEY ("planId") REFERENCES "SubscriptionPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "Invoice_planId_idx" ON "Invoice"("planId");
