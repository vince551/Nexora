-- READ-ONLY preflight for the Nexora tenant-integrity migration.
-- Run this only after confirming a Neon backup/restore point.
-- Every query should return zero rows before the migration is allowed to run.
-- First inspect migration history. All completed migrations should have a
-- finished_at value; investigate any unfinished or rolled-back entries.
SELECT "migration_name", "started_at", "finished_at", "rolled_back_at", "applied_steps_count"
FROM "_prisma_migrations"
ORDER BY "started_at";

SELECT 'EmployeeInvitation' AS table_name, c."id" AS record_id, c."organizationId", e."organizationId" AS employee_organization_id
FROM "EmployeeInvitation" c JOIN "Employee" e ON e."id" = c."employeeId" WHERE c."organizationId" <> e."organizationId";
SELECT 'Attendance' AS table_name, c."id" AS record_id, c."organizationId", e."organizationId" AS employee_organization_id
FROM "Attendance" c JOIN "Employee" e ON e."id" = c."employeeId" WHERE c."organizationId" <> e."organizationId";
SELECT 'LeaveRequest' AS table_name, c."id" AS record_id, c."organizationId", e."organizationId" AS employee_organization_id
FROM "LeaveRequest" c JOIN "Employee" e ON e."id" = c."employeeId" WHERE c."organizationId" <> e."organizationId";
SELECT 'Compensation' AS table_name, c."id" AS record_id, c."organizationId", e."organizationId" AS employee_organization_id
FROM "Compensation" c JOIN "Employee" e ON e."id" = c."employeeId" WHERE c."organizationId" <> e."organizationId";
SELECT 'EmployeeDocument' AS table_name, c."id" AS record_id, c."organizationId", e."organizationId" AS employee_organization_id
FROM "EmployeeDocument" c JOIN "Employee" e ON e."id" = c."employeeId" WHERE c."organizationId" <> e."organizationId";
SELECT 'PerformanceGoal' AS table_name, c."id" AS record_id, c."organizationId", e."organizationId" AS employee_organization_id
FROM "PerformanceGoal" c JOIN "Employee" e ON e."id" = c."employeeId" WHERE c."organizationId" <> e."organizationId";
SELECT 'PerformanceReview' AS table_name, c."id" AS record_id, c."organizationId", e."organizationId" AS employee_organization_id
FROM "PerformanceReview" c JOIN "Employee" e ON e."id" = c."employeeId" WHERE c."organizationId" <> e."organizationId";
SELECT 'OnboardingTask' AS table_name, c."id" AS record_id, c."organizationId", e."organizationId" AS employee_organization_id
FROM "OnboardingTask" c JOIN "Employee" e ON e."id" = c."employeeId" WHERE c."organizationId" <> e."organizationId";
SELECT 'OffboardingCase' AS table_name, c."id" AS record_id, c."organizationId", e."organizationId" AS employee_organization_id
FROM "OffboardingCase" c JOIN "Employee" e ON e."id" = c."employeeId" WHERE c."organizationId" <> e."organizationId";
SELECT 'AssetAssignment employee' AS table_name, c."id" AS record_id, c."organizationId", e."organizationId" AS employee_organization_id
FROM "AssetAssignment" c JOIN "Employee" e ON e."id" = c."employeeId" WHERE c."organizationId" <> e."organizationId";
SELECT 'AssetAssignment asset' AS table_name, c."id" AS record_id, c."organizationId", a."organizationId" AS asset_organization_id
FROM "AssetAssignment" c JOIN "Asset" a ON a."id" = c."assetId" WHERE c."organizationId" <> a."organizationId";
SELECT 'PayrollItem' AS table_name, i."id" AS record_id, r."organizationId" AS run_organization_id, e."organizationId" AS employee_organization_id
FROM "PayrollItem" i JOIN "PayrollRun" r ON r."id" = i."payrollRunId" JOIN "Employee" e ON e."id" = i."employeeId"
WHERE r."organizationId" <> e."organizationId";
SELECT 'Department head' AS table_name, d."id" AS record_id, d."organizationId", e."organizationId" AS head_organization_id
FROM "Department" d JOIN "Employee" e ON e."id" = d."headEmployeeId"
WHERE d."headEmployeeId" IS NOT NULL AND d."organizationId" <> e."organizationId";

-- The compensation guard migration also requires no duplicate current records.
SELECT "organizationId", "employeeId", COUNT(*) AS current_record_count, ARRAY_AGG("id") AS record_ids
FROM "Compensation"
WHERE "effectiveTo" IS NULL
GROUP BY "organizationId", "employeeId"
HAVING COUNT(*) > 1;
