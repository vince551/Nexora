CREATE TABLE "Department" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "headEmployeeId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Department_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Department_organizationId_name_key" ON "Department"("organizationId", "name");
CREATE INDEX "Department_organizationId_createdAt_idx" ON "Department"("organizationId", "createdAt");

ALTER TABLE "Department" ADD CONSTRAINT "Department_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Department" ADD CONSTRAINT "Department_headEmployeeId_fkey"
FOREIGN KEY ("headEmployeeId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Preserve existing department names by creating managed department records for each organization.
INSERT INTO "Department" ("id", "organizationId", "name", "description", "createdAt", "updatedAt")
SELECT 'dept_' || md5("organizationId" || ':' || "department"), "organizationId", "department", '', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Employee"
WHERE trim("department") <> ''
GROUP BY "organizationId", "department"
ON CONFLICT ("organizationId", "name") DO NOTHING;
