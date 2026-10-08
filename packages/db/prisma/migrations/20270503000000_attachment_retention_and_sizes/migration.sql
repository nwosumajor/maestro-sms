-- Approval attachments are kept for 6 years after their request is decided,
-- then the retention sweep removes the BYTES and stamps this column; the row and
-- its sha256 stay so the decision record still names the file it was made on.
ALTER TABLE "workflow_attachment" ADD COLUMN "bytesRemovedAt" TIMESTAMP(3);

-- Discipline evidence records its size (read at confirm) so the per-school
-- storage report can count it. Older rows stay NULL — reported as "size not
-- recorded", never as zero.
ALTER TABLE "discipline_evidence" ADD COLUMN "sizeBytes" INTEGER;
