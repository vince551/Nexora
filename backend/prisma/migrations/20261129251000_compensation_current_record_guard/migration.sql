-- An employee can have only one current compensation record per workspace.
-- The API serializes updates by locking the employee row; this index also
-- protects the invariant against direct SQL and future code paths.
CREATE UNIQUE INDEX "Compensation_one_current_per_employee_key"
ON "Compensation"("organizationId", "employeeId")
WHERE "effectiveTo" IS NULL;
