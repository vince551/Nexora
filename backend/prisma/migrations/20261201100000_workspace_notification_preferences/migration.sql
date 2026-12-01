ALTER TABLE "Organization"
  ADD COLUMN "inAppNotifications" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "notifyLeaveUpdates" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "notifyShiftUpdates" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "notifyDocumentUpdates" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "notifyPeopleUpdates" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "notifyPayrollUpdates" BOOLEAN NOT NULL DEFAULT true;
