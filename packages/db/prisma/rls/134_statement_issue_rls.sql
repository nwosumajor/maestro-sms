-- =============================================================================
-- 134: statement_issue — a statement of account as issued (its QR verifies it).
-- =============================================================================
-- Tenant-scoped like every financial record. The PUBLIC check reads through
-- here: it resolves the school from the RLS-exempt registry by slug FIRST, then
-- looks the code up under that school's GUC — an unauthenticated verifier is
-- confined by the same policy as a member of staff, and another school's code
-- does not exist to the query.
--
-- APPEND-ONLY: INSERT + SELECT, no UPDATE, no DELETE. A statement somebody
-- holds must not change under them.
-- Sentinel: statement_issue_insert.
-- =============================================================================

ALTER TABLE "statement_issue" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "statement_issue" FORCE ROW LEVEL SECURITY;
CREATE POLICY statement_issue_select ON "statement_issue" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY statement_issue_insert ON "statement_issue" FOR INSERT
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT SELECT, INSERT ON "statement_issue" TO major_user;
REVOKE UPDATE, DELETE, TRUNCATE ON "statement_issue" FROM major_user;
