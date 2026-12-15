-- =============================================================================
-- 135: offline_submission — the replay guard for actions saved offline.
-- =============================================================================
-- Tenant-scoped. NOT append-only, deliberately: a claim is written PENDING,
-- then completed with its outcome (UPDATE), and a claim whose request failed
-- for a reason worth retrying is released (DELETE) so the resend can act.
-- Old rows are cleared by the privileged retention sweep after 30 days.
-- Sentinel: offline_submission_delete.
-- =============================================================================

ALTER TABLE "offline_submission" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "offline_submission" FORCE ROW LEVEL SECURITY;
CREATE POLICY offline_submission_select ON "offline_submission" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY offline_submission_insert ON "offline_submission" FOR INSERT
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY offline_submission_update ON "offline_submission" FOR UPDATE
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid)
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY offline_submission_delete ON "offline_submission" FOR DELETE
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "offline_submission" TO major_user;
REVOKE TRUNCATE ON "offline_submission" FROM major_user;
