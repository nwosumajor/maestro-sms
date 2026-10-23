-- =============================================================================
-- 122: payment_evidence (finance stage 6c) — proof of payment.
-- =============================================================================
-- APPEND-ONLY: INSERT + SELECT, no UPDATE, no DELETE. Evidence about money is
-- not edited away; a wrong file is answered by a right one beside it, and both
-- stay. Who may READ it (the finance read scope) is the service's rule; who
-- may see it at all is this tenant policy.
-- Sentinel: payment_evidence_insert.
-- =============================================================================

ALTER TABLE "payment_evidence" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "payment_evidence" FORCE ROW LEVEL SECURITY;
CREATE POLICY payment_evidence_select ON "payment_evidence" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY payment_evidence_insert ON "payment_evidence" FOR INSERT
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT SELECT, INSERT ON "payment_evidence" TO major_user;
REVOKE UPDATE, DELETE, TRUNCATE ON "payment_evidence" FROM major_user;
