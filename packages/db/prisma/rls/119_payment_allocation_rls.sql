-- =============================================================================
-- 119: payment_allocation (finance stage 5) — where a payment's money went.
-- =============================================================================
-- APPEND-ONLY: INSERT + SELECT, no UPDATE, no DELETE. Money is moved by a
-- REVERSAL row plus a new allocation, never by editing one — so the trail of
-- where every payment was applied is complete and permanent. The invariant
-- that a posted payment is fully allocated is enforced by the deferred
-- constraint trigger in migration 20270605000000, not here.
-- Sentinel: payment_allocation_insert.
-- =============================================================================

ALTER TABLE "payment_allocation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "payment_allocation" FORCE ROW LEVEL SECURITY;
CREATE POLICY payment_allocation_select ON "payment_allocation" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY payment_allocation_insert ON "payment_allocation" FOR INSERT
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT SELECT, INSERT ON "payment_allocation" TO major_user;
REVOKE UPDATE, DELETE, TRUNCATE ON "payment_allocation" FROM major_user;
