DROP INDEX IF EXISTS "Invoice_organizationId_periodStart_periodEnd_key";
CREATE INDEX IF NOT EXISTS "Invoice_organizationId_periodStart_periodEnd_idx" ON "Invoice"("organizationId", "periodStart", "periodEnd");
