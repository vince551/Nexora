ALTER TABLE "OrganizationSubscription"
  ADD COLUMN "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "pendingPlanId" TEXT;

ALTER TABLE "OrganizationSubscription"
  ADD CONSTRAINT "OrganizationSubscription_pendingPlanId_fkey"
  FOREIGN KEY ("pendingPlanId") REFERENCES "SubscriptionPlan"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "OrganizationSubscription_pendingPlanId_idx"
  ON "OrganizationSubscription"("pendingPlanId");