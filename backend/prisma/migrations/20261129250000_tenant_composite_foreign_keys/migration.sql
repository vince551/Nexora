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

-- Composite unique keys are required by PostgreSQL for the tenant-aware FKs.
CREATE UNIQUE INDEX "Employee_organizationId_id_tenant_key" ON "Employee"("organizationId", "id");
CREATE UNIQUE INDEX "Asset_organizationId_id_tenant_key" ON "Asset"("organizationId", "id");

-- Keep the original Prisma relations and add a second, stricter tenant-aware
-- foreign key. PostgreSQL permits both constraints on the same scalar fields.
ALTER TABLE "EmployeeInvitation"
  ADD CONSTRAINT "EmployeeInvitation_organizationId_employeeId_tenant_fkey"
  FOREIGN KEY ("organizationId", "employeeId") REFERENCES "Employee"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Attendance"
  ADD CONSTRAINT "Attendance_organizationId_employeeId_tenant_fkey"
  FOREIGN KEY ("organizationId", "employeeId") REFERENCES "Employee"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LeaveRequest"
  ADD CONSTRAINT "LeaveRequest_organizationId_employeeId_tenant_fkey"
  FOREIGN KEY ("organizationId", "employeeId") REFERENCES "Employee"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Compensation"
  ADD CONSTRAINT "Compensation_organizationId_employeeId_tenant_fkey"
  FOREIGN KEY ("organizationId", "employeeId") REFERENCES "Employee"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "EmployeeDocument"
  ADD CONSTRAINT "EmployeeDocument_organizationId_employeeId_tenant_fkey"
  FOREIGN KEY ("organizationId", "employeeId") REFERENCES "Employee"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PerformanceGoal"
  ADD CONSTRAINT "PerformanceGoal_organizationId_employeeId_tenant_fkey"
  FOREIGN KEY ("organizationId", "employeeId") REFERENCES "Employee"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PerformanceReview"
  ADD CONSTRAINT "PerformanceReview_organizationId_employeeId_tenant_fkey"
  FOREIGN KEY ("organizationId", "employeeId") REFERENCES "Employee"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OnboardingTask"
  ADD CONSTRAINT "OnboardingTask_organizationId_employeeId_tenant_fkey"
  FOREIGN KEY ("organizationId", "employeeId") REFERENCES "Employee"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OffboardingCase"
  ADD CONSTRAINT "OffboardingCase_organizationId_employeeId_tenant_fkey"
  FOREIGN KEY ("organizationId", "employeeId") REFERENCES "Employee"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AssetAssignment"
  ADD CONSTRAINT "AssetAssignment_organizationId_employeeId_tenant_fkey"
  FOREIGN KEY ("organizationId", "employeeId") REFERENCES "Employee"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AssetAssignment"
  ADD CONSTRAINT "AssetAssignment_organizationId_assetId_tenant_fkey"
  FOREIGN KEY ("organizationId", "assetId") REFERENCES "Asset"("organizationId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- PayrollItem has no organizationId column. A database trigger enforces that
-- its employee and payroll run belong to the same organization on every write.
CREATE OR REPLACE FUNCTION "nexora_check_payroll_item_tenant"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  target_run_id TEXT;
  target_employee_id TEXT;
  run_organization_id TEXT;
  employee_organization_id TEXT;
  run_status TEXT;
BEGIN
  -- Permit parent/organization cascades; direct deletion of approved items remains blocked.
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'DELETE' THEN
    target_run_id := OLD."payrollRunId";
    target_employee_id := OLD."employeeId";
  ELSE
    target_run_id := NEW."payrollRunId";
    target_employee_id := NEW."employeeId";
  END IF;

  -- Lock the parent run so approval and item writes cannot race each other.
  SELECT "organizationId", "status"
  INTO run_organization_id, run_status
  FROM "PayrollRun"
  WHERE "id" = target_run_id
  FOR UPDATE;

  SELECT "organizationId"
  INTO employee_organization_id
  FROM "Employee"
  WHERE "id" = target_employee_id;

  IF run_organization_id IS NULL OR employee_organization_id IS NULL
     OR run_organization_id <> employee_organization_id THEN
    RAISE EXCEPTION 'Payroll item employee and payroll run must belong to the same organization'
      USING ERRCODE = '23514';
  END IF;

  IF run_status <> 'DRAFT' THEN
    RAISE EXCEPTION 'Payroll items cannot be changed after the payroll run is approved'
      USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "PayrollItem_tenant_guard"
BEFORE INSERT OR UPDATE OR DELETE
ON "PayrollItem"
FOR EACH ROW
EXECUTE FUNCTION "nexora_check_payroll_item_tenant"();

CREATE OR REPLACE FUNCTION "nexora_check_department_head_tenant"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  head_organization_id TEXT;
BEGIN
  IF NEW."headEmployeeId" IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT "organizationId" INTO head_organization_id
  FROM "Employee" WHERE "id" = NEW."headEmployeeId";
  IF head_organization_id IS NULL OR head_organization_id <> NEW."organizationId" THEN
    RAISE EXCEPTION 'Department head must belong to the same organization'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Department_head_tenant_guard"
BEFORE INSERT OR UPDATE OF "organizationId", "headEmployeeId"
ON "Department"
FOR EACH ROW
EXECUTE FUNCTION "nexora_check_department_head_tenant"();
