-- LMS: scheduled release, due dates as a column, work for some pupils only,
-- unlock-in-order modules, file answers and a late-penalty rule.
-- Additive only: every new column is nullable or defaulted, so every row that
-- exists keeps meaning exactly what it meant.

-- AlterTable
ALTER TABLE "school" ADD COLUMN "lmsLatePenaltyPercentPerDay" INTEGER,
ADD COLUMN "lmsLatePenaltyMaxPercent" INTEGER;

-- AlterTable
ALTER TABLE "lms_content" ADD COLUMN "publishAt" TIMESTAMP(3),
ADD COLUMN "releaseNotifiedAt" TIMESTAMP(3),
ADD COLUMN "dueAt" TIMESTAMP(3),
ADD COLUMN "dueSoonNotifiedAt" TIMESTAMP(3),
ADD COLUMN "overdueNotifiedAt" TIMESTAMP(3),
ADD COLUMN "audienceStudentIds" UUID[] DEFAULT ARRAY[]::UUID[],
ADD COLUMN "moduleOrder" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "lms_module" ADD COLUMN "sequential" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "passPercent" INTEGER;

-- AlterTable
ALTER TABLE "lms_submission" ADD COLUMN "fileKey" TEXT,
ADD COLUMN "fileName" TEXT,
ADD COLUMN "fileType" TEXT,
ADD COLUMN "fileSizeBytes" INTEGER,
ADD COLUMN "fileUploaded" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "penaltyPercent" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "penaltyWaived" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "lms_content_publishAt_idx" ON "lms_content"("publishAt");
CREATE INDEX "lms_content_dueAt_idx" ON "lms_content"("dueAt");

-- BACKFILL the due column from the bodies it is derived from. Only well-formed
-- ISO instants are cast: a body holding anything else keeps a NULL dueAt
-- rather than failing the migration on one bad row.
UPDATE "lms_content"
SET "dueAt" = ("body"->>'dueAt')::timestamptz AT TIME ZONE 'UTC'
WHERE "type" = 'ASSIGNMENT'
  AND ("body"->>'dueAt') ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}';
UPDATE "lms_content"
SET "dueAt" = ("body"->'quiz'->>'closesAt')::timestamptz AT TIME ZONE 'UTC'
WHERE "type" = 'QUIZ'
  AND ("body"->'quiz'->>'closesAt') ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}';

-- NO REMINDERS ABOUT THE PAST. Work already due when this ships is marked as
-- reminded, so the first sweep does not tell every family about every deadline
-- a school has ever missed. Work due in the future is reminded normally.
UPDATE "lms_content"
SET "dueSoonNotifiedAt" = now() AT TIME ZONE 'UTC', "overdueNotifiedAt" = now() AT TIME ZONE 'UTC'
WHERE "dueAt" IS NOT NULL AND "dueAt" < (now() AT TIME ZONE 'UTC');
