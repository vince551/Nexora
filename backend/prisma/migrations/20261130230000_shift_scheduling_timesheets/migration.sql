CREATE TYPE "WorkShiftStatus" AS ENUM ('SCHEDULED', 'COMPLETED', 'CANCELLED');
CREATE TYPE "TimesheetStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED');
CREATE TYPE "ShiftSwapStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');
ALTER TABLE "Attendance" ADD COLUMN "workShiftId" TEXT;

CREATE TABLE "ShiftTemplate" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "startTime" TEXT NOT NULL,
  "endTime" TEXT NOT NULL,
  "breakMinutes" INTEGER NOT NULL DEFAULT 0,
  "daysOfWeek" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
  "color" TEXT NOT NULL DEFAULT '#2563eb',
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ShiftTemplate_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ShiftTemplate_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ShiftTemplate_id_organizationId_key" ON "ShiftTemplate"("id", "organizationId");
CREATE UNIQUE INDEX "ShiftTemplate_organizationId_name_key" ON "ShiftTemplate"("organizationId", "name");
CREATE INDEX "ShiftTemplate_organizationId_createdAt_idx" ON "ShiftTemplate"("organizationId", "createdAt");

CREATE UNIQUE INDEX "Employee_id_organizationId_key" ON "Employee"("id", "organizationId");

CREATE TABLE "WorkShift" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "templateId" TEXT,
  "shiftDate" DATE NOT NULL,
  "startAt" TIMESTAMP(3) NOT NULL,
  "endAt" TIMESTAMP(3) NOT NULL,
  "breakMinutes" INTEGER NOT NULL DEFAULT 0,
  "status" "WorkShiftStatus" NOT NULL DEFAULT 'SCHEDULED',
  "notes" TEXT NOT NULL DEFAULT '',
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "WorkShift_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "WorkShift_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "WorkShift_employeeId_organizationId_fkey" FOREIGN KEY ("employeeId", "organizationId") REFERENCES "Employee"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "WorkShift_templateId_organizationId_fkey" FOREIGN KEY ("templateId", "organizationId") REFERENCES "ShiftTemplate"("id", "organizationId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "WorkShift_organizationId_shiftDate_status_idx" ON "WorkShift"("organizationId", "shiftDate", "status");
CREATE INDEX "WorkShift_employeeId_shiftDate_startAt_idx" ON "WorkShift"("employeeId", "shiftDate", "startAt");

CREATE TABLE "Timesheet" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "periodStart" DATE NOT NULL,
  "periodEnd" DATE NOT NULL,
  "regularMinutes" INTEGER NOT NULL DEFAULT 0,
  "overtimeMinutes" INTEGER NOT NULL DEFAULT 0,
  "lateMinutes" INTEGER NOT NULL DEFAULT 0,
  "earlyDepartureMinutes" INTEGER NOT NULL DEFAULT 0,
  "missingCheckoutDays" INTEGER NOT NULL DEFAULT 0,
  "status" "TimesheetStatus" NOT NULL DEFAULT 'DRAFT',
  "submittedAt" TIMESTAMP(3),
  "reviewedById" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "reviewNote" TEXT NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Timesheet_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Timesheet_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "Timesheet_employeeId_organizationId_fkey" FOREIGN KEY ("employeeId", "organizationId") REFERENCES "Employee"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "Timesheet_organizationId_employeeId_periodStart_key" ON "Timesheet"("organizationId", "employeeId", "periodStart");
CREATE INDEX "Timesheet_organizationId_status_periodStart_idx" ON "Timesheet"("organizationId", "status", "periodStart");
CREATE INDEX "Timesheet_employeeId_periodStart_idx" ON "Timesheet"("employeeId", "periodStart");

UPDATE "SubscriptionPlan" SET "features" = jsonb_set(COALESCE("features", '{}'::jsonb), '{shiftScheduling}', 'false'::jsonb, true), "updatedAt" = CURRENT_TIMESTAMP WHERE "code" = 'free';
UPDATE "SubscriptionPlan" SET "features" = jsonb_set(COALESCE("features", '{}'::jsonb), '{shiftScheduling}', '"basic"'::jsonb, true), "updatedAt" = CURRENT_TIMESTAMP WHERE "code" = 'starter';
UPDATE "SubscriptionPlan" SET "features" = jsonb_set(COALESCE("features", '{}'::jsonb), '{shiftScheduling}', '"advanced"'::jsonb, true), "updatedAt" = CURRENT_TIMESTAMP WHERE "code" IN ('professional', 'enterprise');

CREATE TABLE "ShiftSwapRequest" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "shiftId" TEXT NOT NULL,
  "requesterEmployeeId" TEXT NOT NULL,
  "targetEmployeeId" TEXT,
  "note" TEXT NOT NULL DEFAULT '',
  "status" "ShiftSwapStatus" NOT NULL DEFAULT 'PENDING',
  "reviewedById" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "reviewNote" TEXT NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ShiftSwapRequest_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ShiftSwapRequest_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ShiftSwapRequest_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "WorkShift"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ShiftSwapRequest_requesterEmployeeId_fkey" FOREIGN KEY ("requesterEmployeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ShiftSwapRequest_targetEmployeeId_fkey" FOREIGN KEY ("targetEmployeeId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "ShiftSwapRequest_organizationId_status_createdAt_idx" ON "ShiftSwapRequest"("organizationId", "status", "createdAt");
CREATE INDEX "ShiftSwapRequest_requesterEmployeeId_status_idx" ON "ShiftSwapRequest"("requesterEmployeeId", "status");
