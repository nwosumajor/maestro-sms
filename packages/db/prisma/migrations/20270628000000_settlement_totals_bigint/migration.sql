-- A settlement's totals are SUMS over a day's card charges, and were int4 —
-- 2,147,483,647 minor units, NGN 21.4m. A large school's first day of term
-- settles more than that, and the pull (and a CSV import) then failed on
-- `value out of range` every run, recording nothing. Per-line amounts stay int4:
-- one charge is bounded, a day's total is not. Column grants (rls/124) survive
-- ALTER TYPE.
ALTER TABLE "settlement"
  ALTER COLUMN "grossMinor" TYPE BIGINT,
  ALTER COLUMN "feeMinor" TYPE BIGINT,
  ALTER COLUMN "netMinor" TYPE BIGINT,
  ALTER COLUMN "reportedTotalMinor" TYPE BIGINT;
