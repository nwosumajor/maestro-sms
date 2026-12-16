-- The admin "Offline sync" report reads offline_submission newest-first per
-- school (paged, counted). Two facts the device already holds are now kept
-- with each row: WHEN the work was done (so the report can say how late it
-- arrived) and the label the person saw in their own queue. Both nullable:
-- rows written before this, and values the server refuses, stay null.
ALTER TABLE "offline_submission" ADD COLUMN "recordedAt" TIMESTAMP(3);
ALTER TABLE "offline_submission" ADD COLUMN "label" TEXT;

-- Newest-first per school with a TOTAL order (id breaks ties), so the report's
-- offset paging is stable. The table holds at most 30 days of offline traffic.
CREATE INDEX "offline_submission_schoolId_createdAt_id_idx"
  ON "offline_submission" ("schoolId", "createdAt" DESC, "id" DESC);
