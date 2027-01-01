CREATE TYPE "PerformanceGoalStatus" AS ENUM ('ACTIVE', 'COMPLETED', 'CANCELLED');

CREATE TABLE "PerformanceGoal" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "dueDate" DATE,
  "progress" INTEGER NOT NULL DEFAULT 0,
  "status" "PerformanceGoalStatus" NOT NULL DEFAULT 'ACTIVE',
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PerformanceGoal_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "PerformanceGoal_organizationId_employeeId_status_idx" ON "PerformanceGoal"("organizationId", "employeeId", "status");
CREATE INDEX "PerformanceGoal_organizationId_dueDate_idx" ON "PerformanceGoal"("organizationId", "dueDate");

ALTER TABLE "PerformanceGoal" ADD CONSTRAINT "PerformanceGoal_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PerformanceGoal" ADD CONSTRAINT "PerformanceGoal_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
