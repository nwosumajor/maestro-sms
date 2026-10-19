-- =============================================================================
-- 120: receipt (finance stage 6a) — the document a school issued for money it
-- received.
-- =============================================================================
-- Tenant-scoped like every financial record. The PUBLIC receipt check reads
-- through here too: it resolves the school from the RLS-exempt registry by slug
-- FIRST, then looks the code up under that school's GUC — so an
-- unauthenticated verifier is confined by the same policy as a member of staff,
-- and a code from another school does not exist to the query.
--
-- APPEND-ONLY in 6a: INSERT + SELECT, no UPDATE, no DELETE. A receipt a family
-- holds must not change under them. Voiding (6b) will GRANT UPDATE on the void
-- columns ONLY — never on the number, the payment or the code.
-- Sentinel: receipt_insert.
-- =============================================================================

ALTER TABLE "receipt" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "receipt" FORCE ROW LEVEL SECURITY;
CREATE POLICY receipt_select ON "receipt" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY receipt_insert ON "receipt" FOR INSERT
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT SELECT, INSERT ON "receipt" TO major_user;
REVOKE UPDATE, DELETE, TRUNCATE ON "receipt" FROM major_user;
