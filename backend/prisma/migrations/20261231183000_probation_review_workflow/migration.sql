-- Track probation decisions and keep review queues focused on open cases.
CREATE TYPE "ProbationOutcome" AS ENUM ('PENDING', 'CONFIRMED', 'EXTENDED', 'UNSUCCESSFUL');
ALTER TABLE "Employee" ADD COLUMN "probationOutcome" "ProbationOutcome" NOT NULL DEFAULT 'PENDING';
