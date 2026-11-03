-- THE RELEASE SWEEP READS ONLY WHAT IS OWED.
--
-- Every fifteen minutes the notice sweep asks for scheduled items whose time
-- has come and whose notice has not gone out. On a plain index of publishAt
-- that is a range scan over EVERY item ever scheduled, notified or not — a
-- read that grows with the platform's age, fleet-wide, ninety-six times a day.
-- A partial index holding only the owed rows stays the size of the work left:
-- a row leaves it the moment its notice is claimed.
--
-- The sweep runs on the privileged client (no RLS), so the predicate below is
-- matched as written; `"publishAt" <= $1` implies NOT NULL for the planner.
-- The plain index had no other reader: reads decide release with an OR on
-- publishAt, which no btree on it serves.
DROP INDEX IF EXISTS "lms_content_publishAt_idx";
CREATE INDEX "lms_content_release_owed_idx" ON "lms_content" ("publishAt")
  WHERE "releaseNotifiedAt" IS NULL AND "publishAt" IS NOT NULL;

-- A PUPIL'S TIME IN A PERMANENT CLASS, READ AS A RANGE.
--
-- A class row lives for ever (JSS2 is JSS2 every year), so its content grows
-- with the school's age. The to-do feed, a guardian's view, progress and
-- analytics read only the pupil's own time in the class, bounded by createdAt;
-- without this index that bound is a filter over the class's whole history.
-- Measured on 20,000 items in one class among 50 (as the app role, generic
-- plan, Prisma's timestamp parameters): 9-27 ms reading the class's whole
-- history before, ~1 ms reading the ~2,500 entries of one pupil's span after.
-- Tenant-led, so RLS's schoolId is an index condition too; it covers every
-- (schoolId, classId) read by prefix, so that index goes rather than being
-- maintained twice on every write.
CREATE INDEX "lms_content_schoolId_classId_createdAt_idx" ON "lms_content" ("schoolId", "classId", "createdAt");
DROP INDEX IF EXISTS "lms_content_schoolId_classId_idx";
