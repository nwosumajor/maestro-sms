-- A timed assessment's paper is CLOSED FOR the pupil when their time runs out:
-- the work they had saved becomes the submission. This says which submissions
-- were handed in that way rather than by the pupil pressing Submit, so a
-- teacher marking one knows it may stop mid-sentence.
--
-- NOT NULL with a default: every existing row was submitted by its pupil (or is
-- still in progress), which is exactly what `false` says. Adding a column with a
-- constant default does not rewrite the table. No RLS change: `submission`
-- already carries its tenant policy and this adds no new reader.
ALTER TABLE "submission" ADD COLUMN "closedAtDeadline" BOOLEAN NOT NULL DEFAULT false;
