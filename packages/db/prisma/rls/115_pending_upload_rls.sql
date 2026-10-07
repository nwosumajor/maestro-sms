-- =============================================================================
-- pending_upload RLS + grants
-- =============================================================================
-- Tenant-scoped (schoolId non-null). Standard fail-closed predicate. The app
-- role writes a row when it mints an upload link and deletes it when the upload
-- is confirmed, both inside the caller's own school. The abandoned-upload sweep
-- is cross-tenant and runs on the PRIVILEGED client, which bypasses RLS.
-- No UPDATE: a row is created and then removed; nothing about it changes.
-- =============================================================================

ALTER TABLE "pending_upload" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "pending_upload" FORCE  ROW LEVEL SECURITY;
CREATE POLICY pending_upload_select ON "pending_upload" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY pending_upload_insert ON "pending_upload" FOR INSERT
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY pending_upload_delete ON "pending_upload" FOR DELETE
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);

GRANT SELECT, INSERT, DELETE ON "pending_upload" TO major_user;
