-- ============================================================================
-- 132: encryption_key_check — GLOBAL: which key this database is encrypted with.
-- ============================================================================
-- Same posture as plan_price (rls/46) and platform_fee_config (rls/71): no
-- schoolId, no tenant data. RLS enabled; the least-privilege app role may READ
-- the fingerprint (the API compares it at start) and has NO write grant — a
-- process that could rewrite it could make a wrong key look right. It is
-- stamped by the worker through the PRIVILEGED client. The fingerprint is a
-- keyed digest of a fixed label, not the key and not derivable to it.
-- Sentinel policy: encryption_key_check_select.
-- ============================================================================

ALTER TABLE "encryption_key_check" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "encryption_key_check" FORCE ROW LEVEL SECURITY;

GRANT SELECT ON "encryption_key_check" TO major_user;

CREATE POLICY encryption_key_check_select ON "encryption_key_check" FOR SELECT
  USING (true);
