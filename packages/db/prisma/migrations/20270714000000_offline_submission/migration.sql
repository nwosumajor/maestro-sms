-- One row per action a device saved WHILE OFFLINE and sent later, keyed by the
-- Idempotency-Key it was saved with — so a resend (the connection dropped after
-- the server acted, the device retried) returns the FIRST outcome instead of
-- acting twice: no second scan, no second clock-in, no second notice to a
-- family. See common/idempotency.interceptor.ts.
--
-- A WORKING RECORD, not history: cleared after 30 days by the retention sweep
-- (the createdAt index below), so it is bounded by a month of offline traffic,
-- never by the school's age.
CREATE TABLE "offline_submission" (
  "id"         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "schoolId"   UUID NOT NULL,
  "userId"     UUID NOT NULL,
  "key"        TEXT NOT NULL,
  "route"      TEXT NOT NULL,
  "status"     TEXT NOT NULL,
  "httpStatus" INTEGER,
  "response"   JSONB,
  "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- A key is unique per PERSON within a school: one person's resend can only ever
-- find their own first attempt.
CREATE UNIQUE INDEX "offline_submission_schoolId_userId_key_key" ON "offline_submission" ("schoolId", "userId", "key");
CREATE INDEX "offline_submission_schoolId_idx" ON "offline_submission" ("schoolId");
CREATE INDEX "offline_submission_createdAt_idx" ON "offline_submission" ("createdAt");

ALTER TABLE "offline_submission"
  ADD CONSTRAINT "offline_submission_schoolId_fkey"
  FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
