ALTER TABLE "Organization" ADD COLUMN "employeeJoinCodeHash" TEXT;
ALTER TABLE "Organization" ADD COLUMN "employeeJoinEnabled" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "Organization_employeeJoinCodeHash_key" ON "Organization"("employeeJoinCodeHash");
CREATE TABLE "EmployeeJoinRequest" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "passwordHash" TEXT,
  "verificationTokenHash" TEXT NOT NULL,
  "verificationExpiresAt" TIMESTAMP(3) NOT NULL,
  "emailVerifiedAt" TIMESTAMP(3),
  "status" TEXT NOT NULL DEFAULT 'PENDING_VERIFICATION',
  "reviewedAt" TIMESTAMP(3),
  "reviewedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EmployeeJoinRequest_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "EmployeeJoinRequest_verificationTokenHash_key" ON "EmployeeJoinRequest"("verificationTokenHash");
CREATE UNIQUE INDEX "EmployeeJoinRequest_organizationId_email_key" ON "EmployeeJoinRequest"("organizationId","email");
CREATE INDEX "EmployeeJoinRequest_organizationId_status_createdAt_idx" ON "EmployeeJoinRequest"("organizationId","status","createdAt");
ALTER TABLE "EmployeeJoinRequest" ADD CONSTRAINT "EmployeeJoinRequest_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "EmployeeJoinRequest" ADD CONSTRAINT "EmployeeJoinRequest_employeeId_organizationId_fkey" FOREIGN KEY ("employeeId", "organizationId") REFERENCES "Employee"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
