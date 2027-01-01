ALTER TABLE "JobApplication" ADD COLUMN "employeeId" TEXT;

CREATE UNIQUE INDEX "JobApplication_employeeId_key" ON "JobApplication"("employeeId");

ALTER TABLE "JobApplication"
ADD CONSTRAINT "JobApplication_employeeId_fkey"
FOREIGN KEY ("employeeId") REFERENCES "Employee"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;
