-- EXTRA TIME is the commonest exam accommodation, and this record — a pupil's
-- accommodation, with a reason, granted by a named member of staff, kept after
-- it is withdrawn — is where it belongs. Until now the record could only switch
-- integrity monitoring OFF.
--
-- `extraTimePercent`: how much longer this pupil's timed papers run (25 = a
-- quarter more). 0 = none. Bounded by a CHECK, so no door can store a figure
-- that would keep a paper open for ever.
--
-- `monitoringExempt`: whether this accommodation ALSO switches monitoring off.
-- It defaults to TRUE and NOT NULL, because that is what every existing row has
-- always meant — so nothing changes for any accommodation already granted. A
-- pupil who needs more time is not thereby a pupil whose screen reader trips the
-- paste detector, and the two must be separately choosable.
--
-- Constant defaults: no table rewrite. No RLS change: the table already carries
-- its tenant policy and its grants, and this adds no reader outside it.
ALTER TABLE "student_integrity_exemption"
  ADD COLUMN "extraTimePercent" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "monitoringExempt" BOOLEAN NOT NULL DEFAULT true,
  ADD CONSTRAINT "student_integrity_exemption_extra_time_range"
    CHECK ("extraTimePercent" >= 0 AND "extraTimePercent" <= 100);
