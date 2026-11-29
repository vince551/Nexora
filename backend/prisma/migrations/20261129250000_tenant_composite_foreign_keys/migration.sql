-- Fail closed if any existing row already links records across organizations.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "EmployeeInvitation" c JOIN "Employee" e ON e."id" = c."employeeId" WHERE c."organizationId" <> e."organizationId") THEN
    RAISE EXCEPTION 'Tenant integrity migration blocked: EmployeeInvitation organization/employee mismatch';
  END IF;
  IF EXISTS (SELECT 1 FROM "Attendance" c JOIN "Employee" e ON e."id" = c."employeeId" WHERE c."organizationId" <> e."organizationId") THEN
    RAISE EXCEPTION 'Tenant integrity migration blocked: Attendance organization/employee mismatch';
  END IF;
  IF EXISTS (SELECT 1 FROM "LeaveRequest" c JOIN "Employee" e ON e."id" = c."employeeId" WHERE c."organizationId" <> e."organizationId") THEN
    RAISE EXCEPTION 'Tenant integrity migration blocked: LeaveRequest organization/employee mismatch';
  END IF;
  IF EXISTS (SELECT 1 FROM "Compensation" c JOIN "Employee" e ON e."id" = c."employeeId" WHERE c."organizationId" <> e."organizationId") THEN
    RAISE EXCEPTION 'Tenant integrity migration blocked: Compensation organization/employee mismatch';
  END IF;
  IF EXISTS (SELECT 1 FROM "EmployeeDocument" c JOIN "Employee" e ON e."id" = c."employeeId" WHERE c."organizationId" <> e."organizationId") THEN
    RAISE EXCEPTION 'Tenant integrity migration blocked: EmployeeDocument organization/employee mismatch';
  END IF;
  IF EXISTS (SELECT 1 FROM "PerformanceGoal" c JOIN "Employee" e ON e."id" = c."employeeId" WHERE c."organizationId" <> e."organizationId") THEN
    RAISE EXCEPTION 'Tenant integrity migration blocked: PerformanceGoal organization/employee mismatch';
  END IF;
  IF EXISTS (SELECT 1 FROM "PerformanceReview" c JOIN "Employee" e ON e."id" = c."employeeId" WHERE c."organizationId" <> e."organizationId") THEN
    RAISE EXCEPTION 'Tenant integrity migration blocked: PerformanceReview organization/employee mismatch';
  END IF;
  IF EXISTS (SELECT 1 FROM "OnboardingTask" c JOIN "Employee" e ON e."id" = c."employeeId" WHERE c."organizationId" <> e."organizationId") THEN
    RAISE EXCEPTION 'Tenant integrity migration blocked: OnboardingTask organization/employee mismatch';
  END IF;
  IF EXISTS (SELECT 1 FROM "OffboardingCase" c JOIN "Employee" e ON e."id" = c."employeeId" WHERE c."organizationId" <> e."organizationId") THEN
    RAISE EXCEPTION 'Tenant integrity migration blocked: OffboardingCase organization/employee mismatch';
  END IF;
  IF EXISTS (SELECT 1 FROM "AssetAssignment" c JOIN "Employee" e ON e."id" = c."employeeId" WHERE c."organizationId" <> e."organizationId") THEN
    RAISE EXCEPTION 'Tenant integrity migration blocked: AssetAssignment organization/employee mismatch';
  END IF;
  IF EXISTS (SELECT 1 FROM "AssetAssignment" c JOIN "Asset" a ON a."id" = c."assetId" WHERE c."organizationId" <> a."organizationId") THEN
    RAISE EXCEPTION 'Tenant integrity migration blocked: AssetAssignment organization/asset mismatch';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "PayrollItem" i
    JOIN "PayrollRun" r ON r."id" = i."payrollRunId"
    JOIN "Employee" e ON e."id" = i."employeeId"
    WHERE r."organizationId" <> e."organizationId"
  ) THEN
    RAISE EXCEPTION 'Tenant integrity migration blocked: PayrollItem run/employee organization mismatch';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "Department" d
    JOIN "Employee" e ON e."id" = d."headEmployeeId"
    WHERE d."headEmployeeId" IS NOT NULL AND d."organizationId" <> e."organizationId"
  ) THEN
    RAISE EXCEPTION 'Tenant integrity migration blocked: Department head organization mismatch';
  END IF;
END $$;

-- PayrollItem previously had no tenant key of its own. Derive it from its
-- parent payroll run, then enforce that both the run and employee share it.
ALTER TABLE "PayrollItem" ADD COLUMN "organizationId" TEXT;
UPDATE "PayrollItem" i
SET "organizationId" = r."organizationId"
FROM "PayrollRun" r
WHERE r."id" = i."payrollRunId";
ALTER TABLE "PayrollItem" ALTER COLUMN "organizationId" SET NOT NULL;

-- Composite candidate keys used by tenant-scoped foreign keys.
CREATE UNIQUE INDEX "Employee_organizationId_id_key" ON "Employee"("organizationId", "id");
CREATE UNIQUE INDEX "Asset_organizationId_id_key" ON "Asset"("organizationId", "id");
CREATE UNIQUE INDEX "PayrollRun_organizationId_id_key" ON "PayrollRun"("organizationId", "id");

-- Replace employee-only references with organization + employee references.
ALTER TABLE "EmployeeInvitation" DROP CONSTRAINT "EmployeeInvitation_employeeId_fkey";
ALTER TABLE "Attendance" DROP CONSTRAINT "Attendance_employeeId_fkey";
ALTER TABLE "LeaveRequest" DROP CONSTRAINT "LeaveRequest_employeeId_fkey";
ALTER TABLE "Compensation" DROP CONSTRAINT "Compensation_employeeId_fkey";
ALTER TABLE "EmployeeDocument" DROP CONSTRAINT "EmployeeDocument_employeeId_fkey";
ALTER TABLE "PerformanceGoal" DROP CONSTRAINT "PerformanceGoal_employeeId_fkey";
ALTER TABLE "PerformanceReview" DROP CONSTRAINT "PerformanceReview_employeeId_fkey";
ALTER TABLE "OnboardingTask" DROP CONSTRAINT "OnboardingTask_employeeId_fkey";
ALTER TABLE "OffboardingCase" DROP CONSTRAINT "OffboardingCase_employeeId_fkey";
ALTER TABLE "AssetAssignment" DROP CONSTRAINT "AssetAssignment_employeeId_fkey";
ALTER TABLE "AssetAssignment" DROP CONSTRAINT "AssetAssignment_assetId_fkey";
ALTER TABLE "PayrollItem" DROP CONSTRAINT "PayrollItem_payrollRunId_fkey";
ALTER TABLE "PayrollItem" DROP CONSTRAINT "PayrollItem_employeeId_fkey";

ALTER TABLE "EmployeeInvitation"
  ADD CONSTRAINT "EmployeeInvitation_organizationId_employeeId_fkey"
  FOREIGN KEY ("organizationId", "employeeId") REFERENCES "Employee"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Attendance"
  ADD CONSTRAINT "Attendance_organizationId_employeeId_fkey"
  FOREIGN KEY ("organizationId", "employeeId") REFERENCES "Employee"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LeaveRequest"
  ADD CONSTRAINT "LeaveRequest_organizationId_employeeId_fkey"
  FOREIGN KEY ("organizationId", "employeeId") REFERENCES "Employee"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Compensation"
  ADD CONSTRAINT "Compensation_organizationId_employeeId_fkey"
  FOREIGN KEY ("organizationId", "employeeId") REFERENCES "Employee"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "EmployeeDocument"
  ADD CONSTRAINT "EmployeeDocument_organizationId_employeeId_fkey"
  FOREIGN KEY ("organizationId", "employeeId") REFERENCES "Employee"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PerformanceGoal"
  ADD CONSTRAINT "PerformanceGoal_organizationId_employeeId_fkey"
  FOREIGN KEY ("organizationId", "employeeId") REFERENCES "Employee"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PerformanceReview"
  ADD CONSTRAINT "PerformanceReview_organizationId_employeeId_fkey"
  FOREIGN KEY ("organizationId", "employeeId") REFERENCES "Employee"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OnboardingTask"
  ADD CONSTRAINT "OnboardingTask_organizationId_employeeId_fkey"
  FOREIGN KEY ("organizationId", "employeeId") REFERENCES "Employee"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OffboardingCase"
  ADD CONSTRAINT "OffboardingCase_organizationId_employeeId_fkey"
  FOREIGN KEY ("organizationId", "employeeId") REFERENCES "Employee"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AssetAssignment"
  ADD CONSTRAINT "AssetAssignment_organizationId_employeeId_fkey"
  FOREIGN KEY ("organizationId", "employeeId") REFERENCES "Employee"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AssetAssignment"
  ADD CONSTRAINT "AssetAssignment_organizationId_assetId_fkey"
  FOREIGN KEY ("organizationId", "assetId") REFERENCES "Asset"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PayrollItem"
  ADD CONSTRAINT "PayrollItem_organizationId_payrollRunId_fkey"
  FOREIGN KEY ("organizationId", "payrollRunId") REFERENCES "PayrollRun"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PayrollItem"
  ADD CONSTRAINT "PayrollItem_organizationId_employeeId_fkey"
  FOREIGN KEY ("organizationId", "employeeId") REFERENCES "Employee"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
