ALTER TABLE "Employee" ADD COLUMN "managerEmployeeId" TEXT;

CREATE INDEX "Employee_managerEmployeeId_idx" ON "Employee"("managerEmployeeId");

ALTER TABLE "Employee"
  ADD CONSTRAINT "Employee_managerEmployeeId_fkey"
  FOREIGN KEY ("managerEmployeeId") REFERENCES "Employee"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
