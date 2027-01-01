CREATE TYPE "OrganizationVerificationStatus" AS ENUM ('NOT_SUBMITTED', 'PENDING', 'VERIFIED', 'REJECTED');
CREATE TYPE "JobWorkArrangement" AS ENUM ('ON_SITE', 'HYBRID', 'REMOTE');

ALTER TABLE "Organization"
  ADD COLUMN "verificationStatus" "OrganizationVerificationStatus" NOT NULL DEFAULT 'NOT_SUBMITTED',
  ADD COLUMN "verificationLegalName" TEXT,
  ADD COLUMN "verificationRegistrationNumber" TEXT,
  ADD COLUMN "verificationEvidenceUrl" TEXT,
  ADD COLUMN "verificationSubmittedAt" TIMESTAMP(3),
  ADD COLUMN "verificationReviewedAt" TIMESTAMP(3),
  ADD COLUMN "verificationReviewedById" TEXT,
  ADD COLUMN "verificationReviewNote" TEXT;

ALTER TABLE "JobOpening"
  ADD COLUMN "workArrangement" "JobWorkArrangement" NOT NULL DEFAULT 'ON_SITE',
  ADD COLUMN "salaryMin" INTEGER,
  ADD COLUMN "salaryMax" INTEGER,
  ADD COLUMN "salaryCurrency" TEXT NOT NULL DEFAULT 'KES';
