-- =============================================================================
-- 125: settlement_hold (finance stage 7c) — DENY-ALL to the app role.
-- =============================================================================
-- A refused provider settlement may name OTHER schools' charges — that is
-- usually why it was refused. No school may read it: row security is on, the
-- app role holds no grant and no policy admits it. The daily pull and the
-- operator console use the privileged client.
-- Sentinel: settlement_hold_deny.
-- =============================================================================

ALTER TABLE "settlement_hold" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "settlement_hold" FORCE ROW LEVEL SECURITY;
REVOKE ALL ON "settlement_hold" FROM major_user;
-- An explicit deny, so the sentinel names a policy and the intent is in the
-- catalogue, not only in the absence of a grant.
CREATE POLICY settlement_hold_deny ON "settlement_hold" FOR ALL USING (false) WITH CHECK (false);
