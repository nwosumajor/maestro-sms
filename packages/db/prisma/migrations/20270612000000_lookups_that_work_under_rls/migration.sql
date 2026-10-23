-- Measured at ten-year volume AS THE APP ROLE (finance stage 6c review): three
-- stage-6 lookups that an index served for the superuser and not for the
-- tenant. Under row-level security Postgres will not evaluate a NON-LEAKPROOF
-- function (lower, btrim, ILIKE) ahead of the policy, so an index on such an
-- EXPRESSION is unusable by the app role; an index on a plain column compared
-- with `=` (texteq is leakproof) is.

-- 1. "Has this bank / teller reference been used?" — asked on every payment
--    recorded. The expression index on lower(btrim(reference)) was never used
--    by the app role: 197 ms (one reference) and 548 ms (the approver queue's
--    200), a scan of every payment the school ever took. The normalised key is
--    now a COLUMN, kept by a trigger. A plain nullable column, not a GENERATED
--    one: adding a stored generated column rewrites the whole table under an
--    exclusive lock, which would stall every payment during the deploy.
ALTER TABLE "payment" ADD COLUMN "referenceKey" TEXT;

CREATE OR REPLACE FUNCTION payment_reference_key() RETURNS trigger AS $$
BEGIN
  NEW."referenceKey" := NULLIF(lower(btrim(NEW."reference")), '');
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER payment_reference_key
  BEFORE INSERT OR UPDATE OF "reference" ON "payment"
  FOR EACH ROW EXECUTE FUNCTION payment_reference_key();

UPDATE "payment" SET "referenceKey" = NULLIF(lower(btrim("reference")), '') WHERE "reference" IS NOT NULL;

DROP INDEX IF EXISTS "payment_school_reference_ci_idx";
CREATE INDEX "payment_school_reference_key_idx" ON "payment" ("schoolId", "referenceKey") WHERE "referenceKey" IS NOT NULL;

-- 2. The cash desk. (schoolId, recordedById, createdAt) served one till, but
--    the office's "who keyed today" walked EVERY desk payment the school ever
--    took to find today's. Date second: every desk query is a range over one day.
DROP INDEX IF EXISTS "payment_desk_day_idx";
CREATE INDEX "payment_desk_day_idx" ON "payment" ("schoolId", "createdAt", "recordedById") WHERE "manual";

-- 3. The cash desk's pupil search. ILIKE cannot use an index under RLS at all,
--    so the search is bounded by which rows it must READ: everyone the school
--    has ever had (alumni are never deleted) versus who is on roll now. The
--    on-roll test is `status = 'ACTIVE'` (leakproof), so this bounds a search by
--    the school's SIZE, not its age.
CREATE INDEX "user_school_active_idx" ON "user" ("schoolId") WHERE "status" = 'ACTIVE';
