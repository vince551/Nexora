CREATE TABLE "EmployeeHistory" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "changeType" TEXT NOT NULL,
  "summary" TEXT NOT NULL,
  "details" JSONB,
  "effectiveDate" DATE NOT NULL,
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "EmployeeHistory_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "EmployeeHistory_organizationId_employeeId_effectiveDate_idx"
  ON "EmployeeHistory"("organizationId", "employeeId", "effectiveDate");
CREATE INDEX "EmployeeHistory_createdById_createdAt_idx"
  ON "EmployeeHistory"("createdById", "createdAt");

ALTER TABLE "EmployeeHistory"
  ADD CONSTRAINT "EmployeeHistory_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "Organization"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "EmployeeHistory"
  ADD CONSTRAINT "EmployeeHistory_employeeId_fkey"
  FOREIGN KEY ("employeeId") REFERENCES "Employee"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
