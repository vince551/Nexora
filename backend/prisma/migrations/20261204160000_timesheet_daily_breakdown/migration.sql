ALTER TABLE "Timesheet"
ADD COLUMN "dailyBreakdown" JSONB NOT NULL DEFAULT '[]'::jsonb;
