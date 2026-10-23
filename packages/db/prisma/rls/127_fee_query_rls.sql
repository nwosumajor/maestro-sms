-- =============================================================================
-- 127: fee_query + fee_query_message (finance stage 8c).
-- =============================================================================
-- fee_query: INSERT + SELECT, UPDATE on the status / owner / close columns only
-- (what a question is ABOUT is never rewritten). fee_query_message: INSERT +
-- SELECT only — the thread is append-only. No DELETE on either. Which rows a
-- family may read is the service's relationship scope; RLS keeps them in the
-- school.
-- Sentinel: fee_query_message_insert.
-- =============================================================================

ALTER TABLE "fee_query" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "fee_query" FORCE ROW LEVEL SECURITY;
CREATE POLICY fee_query_select ON "fee_query" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY fee_query_insert ON "fee_query" FOR INSERT
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY fee_query_update ON "fee_query" FOR UPDATE
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid)
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT SELECT, INSERT ON "fee_query" TO major_user;
GRANT UPDATE ("status", "assignedToId", "lastMessageAt", "closedAt", "closedById", "updatedAt") ON "fee_query" TO major_user;
REVOKE DELETE, TRUNCATE ON "fee_query" FROM major_user;

ALTER TABLE "fee_query_message" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "fee_query_message" FORCE ROW LEVEL SECURITY;
CREATE POLICY fee_query_message_select ON "fee_query_message" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY fee_query_message_insert ON "fee_query_message" FOR INSERT
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT SELECT, INSERT ON "fee_query_message" TO major_user;
REVOKE UPDATE, DELETE, TRUNCATE ON "fee_query_message" FROM major_user;
