-- Finance stage 6c: "has this bank / teller reference been used before?" is
-- asked on every manual payment, school-wide and case-insensitively. Without
-- this it is a scan of every payment the school has ever taken. Tenant-leading
-- so the RLS predicate on "schoolId" and the lookup are one index range;
-- partial, because most gateway-free payments carry no reference at all.
CREATE INDEX "payment_school_reference_ci_idx"
  ON "payment" ("schoolId", lower(btrim("reference")))
  WHERE "reference" IS NOT NULL;
