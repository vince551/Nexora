-- Extend employee records with core employment and workplace details.
ALTER TABLE "Employee"
  ADD COLUMN "phone" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "workLocation" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "employmentType" TEXT NOT NULL DEFAULT 'FULL_TIME',
  ADD COLUMN "employmentStartDate" DATE,
  ADD COLUMN "contractEndDate" DATE,
  ADD COLUMN "probationEndDate" DATE;
