ALTER TABLE "Department"
ADD COLUMN "profileImageData" TEXT;

CREATE TABLE "DepartmentAnnouncement" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "departmentId" TEXT NOT NULL,
  "authorUserId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "message" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DepartmentAnnouncement_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "DepartmentAnnouncement_organizationId_departmentId_createdAt_idx"
ON "DepartmentAnnouncement"("organizationId", "departmentId", "createdAt");

ALTER TABLE "DepartmentAnnouncement"
ADD CONSTRAINT "DepartmentAnnouncement_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "Organization"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DepartmentAnnouncement"
ADD CONSTRAINT "DepartmentAnnouncement_departmentId_fkey"
FOREIGN KEY ("departmentId") REFERENCES "Department"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DepartmentAnnouncement"
ADD CONSTRAINT "DepartmentAnnouncement_authorUserId_fkey"
FOREIGN KEY ("authorUserId") REFERENCES "User"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Department" ADD COLUMN "archivedAt" TIMESTAMP(3);
