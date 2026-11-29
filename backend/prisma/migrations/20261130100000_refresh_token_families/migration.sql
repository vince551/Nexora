-- Track refresh-token rotation families so replaying a revoked token
-- revokes every still-active descendant in that session family.
ALTER TABLE "RefreshSession"
ADD COLUMN "familyId" TEXT;

UPDATE "RefreshSession"
SET "familyId" = gen_random_uuid()::text
WHERE "familyId" IS NULL;

ALTER TABLE "RefreshSession"
ALTER COLUMN "familyId" SET NOT NULL;

CREATE INDEX "RefreshSession_familyId_revokedAt_idx"
ON "RefreshSession"("familyId", "revokedAt");
