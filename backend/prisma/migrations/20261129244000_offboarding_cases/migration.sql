CREATE TYPE "OffboardingStatus" AS ENUM ('OPEN', 'IN_PROGRESS', 'COMPLETED');

CREATE TABLE "OffboardingCase" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "lastWorkingDay" DATE NOT NULL,
  "reason" TEXT NOT NULL DEFAULT '',
  "notes" TEXT NOT NULL DEFAULT '',
  "status" "OffboardingStatus" NOT NULL DEFAULT 'OPEN',
  "createdById" TEXT NOT NULL,
  "completedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "OffboardingCase_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "OffboardingTask" (
  "id" TEXT NOT NULL,
  "caseId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "status" "OnboardingTaskStatus" NOT NULL DEFAULT 'PENDING',
  "completedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "OffboardingTask_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "OffboardingCase_employeeId_key" ON "OffboardingCase"("employeeId");
CREATE INDEX "OffboardingCase_organizationId_status_lastWorkingDay_idx" ON "OffboardingCase"("organizationId", "status", "lastWorkingDay");
CREATE INDEX "OffboardingTask_caseId_status_idx" ON "OffboardingTask"("caseId", "status");

ALTER TABLE "OffboardingCase" ADD CONSTRAINT "OffboardingCase_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OffboardingCase" ADD CONSTRAINT "OffboardingCase_employeeId_fkey"
  FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OffboardingTask" ADD CONSTRAINT "OffboardingTask_caseId_fkey"
  FOREIGN KEY ("caseId") REFERENCES "OffboardingCase"("id") ON DELETE CASCADE ON UPDATE CASCADE;
