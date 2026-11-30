CREATE TYPE "JobOpeningStatus" AS ENUM ('DRAFT', 'OPEN', 'ON_HOLD', 'CLOSED');
CREATE TYPE "JobEmploymentType" AS ENUM ('FULL_TIME', 'PART_TIME', 'CONTRACT', 'INTERN', 'TEMPORARY');
CREATE TYPE "ApplicationStage" AS ENUM ('NEW', 'SCREENING', 'INTERVIEW', 'OFFER', 'HIRED', 'REJECTED', 'WITHDRAWN');

CREATE TABLE "JobOpening" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "department" TEXT NOT NULL DEFAULT 'Unassigned',
  "employmentType" "JobEmploymentType" NOT NULL DEFAULT 'FULL_TIME',
  "location" TEXT NOT NULL DEFAULT '',
  "description" TEXT NOT NULL,
  "requirements" TEXT NOT NULL DEFAULT '',
  "status" "JobOpeningStatus" NOT NULL DEFAULT 'DRAFT',
  "closingDate" DATE,
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "JobOpening_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "JobOpening_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "JobOpening_id_organizationId_key" ON "JobOpening"("id", "organizationId");

CREATE TABLE "JobApplication" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "jobId" TEXT NOT NULL,
  "fullName" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "phone" TEXT NOT NULL DEFAULT '',
  "source" TEXT NOT NULL DEFAULT 'DIRECT',
  "resumeUrl" TEXT NOT NULL DEFAULT '',
  "notes" TEXT NOT NULL DEFAULT '',
  "stage" "ApplicationStage" NOT NULL DEFAULT 'NEW',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "JobApplication_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "JobApplication_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "JobApplication_jobId_organizationId_fkey" FOREIGN KEY ("jobId", "organizationId") REFERENCES "JobOpening"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "JobOpening_organizationId_status_createdAt_idx" ON "JobOpening"("organizationId", "status", "createdAt");
CREATE UNIQUE INDEX "JobApplication_jobId_email_key" ON "JobApplication"("jobId", "email");
CREATE INDEX "JobApplication_organizationId_stage_createdAt_idx" ON "JobApplication"("organizationId", "stage", "createdAt");
CREATE INDEX "JobApplication_jobId_stage_createdAt_idx" ON "JobApplication"("jobId", "stage", "createdAt");
