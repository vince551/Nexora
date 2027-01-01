CREATE TYPE "PayFrequency" AS ENUM ('MONTHLY', 'BIWEEKLY', 'WEEKLY', 'HOURLY');

CREATE TABLE "Compensation" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "amount" DECIMAL(12,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'KES',
  "frequency" "PayFrequency" NOT NULL DEFAULT 'MONTHLY',
  "effectiveFrom" DATE NOT NULL,
  "effectiveTo" DATE,
  "notes" TEXT NOT NULL DEFAULT '',
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Compensation_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "Compensation_organizationId_employeeId_effectiveFrom_idx" ON "Compensation"("organizationId", "employeeId", "effectiveFrom");
CREATE INDEX "Compensation_organizationId_effectiveTo_idx" ON "Compensation"("organizationId", "effectiveTo");
ALTER TABLE "Compensation" ADD CONSTRAINT "Compensation_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Compensation" ADD CONSTRAINT "Compensation_employeeId_fkey"
FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
