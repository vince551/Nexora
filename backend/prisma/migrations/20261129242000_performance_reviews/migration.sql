CREATE TABLE "PerformanceReview" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "reviewPeriod" TEXT NOT NULL,
  "rating" INTEGER NOT NULL,
  "summary" TEXT NOT NULL,
  "strengths" TEXT NOT NULL DEFAULT '',
  "improvements" TEXT NOT NULL DEFAULT '',
  "nextPeriodGoals" TEXT NOT NULL DEFAULT '',
  "createdById" TEXT NOT NULL,
  "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PerformanceReview_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PerformanceReview_organizationId_employeeId_reviewPeriod_key" ON "PerformanceReview"("organizationId", "employeeId", "reviewPeriod");
CREATE INDEX "PerformanceReview_organizationId_publishedAt_idx" ON "PerformanceReview"("organizationId", "publishedAt");
ALTER TABLE "PerformanceReview" ADD CONSTRAINT "PerformanceReview_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PerformanceReview" ADD CONSTRAINT "PerformanceReview_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
