-- =============================================================================
-- 128: user_name_token — the words of a person's name, for indexed search.
-- =============================================================================
-- SELECT only, within the school. Written ONLY by the SECURITY DEFINER trigger
-- on "user" (migration 20270624000000), so the app role holds no INSERT,
-- UPDATE or DELETE: a token can only ever say what the name says.
-- Sentinel: user_name_token_select.
-- =============================================================================

ALTER TABLE "user_name_token" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "user_name_token" FORCE ROW LEVEL SECURITY;
CREATE POLICY user_name_token_select ON "user_name_token" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT SELECT ON "user_name_token" TO major_user;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON "user_name_token" FROM major_user;
