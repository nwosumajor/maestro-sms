-- =============================================================================
-- workflow_attachment RLS + grants
-- =============================================================================
-- Tenant-scoped (schoolId non-null). Standard fail-closed predicate. Who may see
-- a request's files (initiator + review-permission holders) is enforced in
-- WorkflowService with the SAME rule as reading the request; RLS backstops the
-- tenant boundary.
--
-- No UPDATE: a row is never changed (a different file is a different row, and
-- the sha256 an approval recorded must keep naming the bytes it named). DELETE
-- is granted because the initiator may remove a file while the request is a
-- DRAFT or sent back for revision — the service refuses it once under review.
-- =============================================================================

ALTER TABLE "workflow_attachment" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "workflow_attachment" FORCE  ROW LEVEL SECURITY;
CREATE POLICY workflow_attachment_select ON "workflow_attachment" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY workflow_attachment_insert ON "workflow_attachment" FOR INSERT
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY workflow_attachment_delete ON "workflow_attachment" FOR DELETE
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);

GRANT SELECT, INSERT, DELETE ON "workflow_attachment" TO major_user;
