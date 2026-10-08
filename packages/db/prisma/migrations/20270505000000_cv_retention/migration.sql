-- CV retention: an unsuccessful candidate's CV is removed six months after they
-- were turned down (rejected, or the vacancy closed or was filled without them).
-- Nothing recorded WHEN either happened, so add the two moments and the stamp.
ALTER TABLE "job_requisition" ADD COLUMN "closedAt" TIMESTAMP(3);
ALTER TABLE "applicant" ADD COLUMN "decidedAt" TIMESTAMP(3);
ALTER TABLE "applicant" ADD COLUMN "cvRemovedAt" TIMESTAMP(3);

-- BACKFILL from the best evidence there is: the row's last change. For a closed
-- vacancy or a decided candidate that is the change that closed or decided it
-- unless the row was edited since — in which case the clock starts LATER, so a
-- CV is kept a little longer, never removed early.
UPDATE "job_requisition" SET "closedAt" = "updatedAt" WHERE status IN ('CLOSED', 'FILLED');
UPDATE "applicant" SET "decidedAt" = "updatedAt" WHERE stage IN ('REJECTED', 'HIRED');
