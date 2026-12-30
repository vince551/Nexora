CREATE TABLE "PlatformAnnouncement" (
  "id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "message" TEXT NOT NULL,
  "category" TEXT NOT NULL DEFAULT 'GENERAL',
  "audience" TEXT NOT NULL,
  "channel" TEXT NOT NULL,
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlatformAnnouncement_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PlatformAnnouncementRecipient" (
  "id" TEXT NOT NULL,
  "announcementId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "nameSnapshot" TEXT NOT NULL,
  "emailSnapshot" TEXT NOT NULL,
  "emailStatus" TEXT NOT NULL DEFAULT 'NOT_REQUESTED',
  "emailError" TEXT,
  "emailSentAt" TIMESTAMP(3),
  "readAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlatformAnnouncementRecipient_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "PlatformAnnouncement_createdAt_idx" ON "PlatformAnnouncement"("createdAt");
CREATE UNIQUE INDEX "PlatformAnnouncementRecipient_announcementId_userId_key" ON "PlatformAnnouncementRecipient"("announcementId", "userId");
CREATE INDEX "PlatformAnnouncementRecipient_userId_readAt_createdAt_idx" ON "PlatformAnnouncementRecipient"("userId", "readAt", "createdAt");
CREATE INDEX "PlatformAnnouncementRecipient_announcementId_emailStatus_idx" ON "PlatformAnnouncementRecipient"("announcementId", "emailStatus");
ALTER TABLE "PlatformAnnouncementRecipient" ADD CONSTRAINT "PlatformAnnouncementRecipient_announcementId_fkey" FOREIGN KEY ("announcementId") REFERENCES "PlatformAnnouncement"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PlatformAnnouncementRecipient" ADD CONSTRAINT "PlatformAnnouncementRecipient_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
