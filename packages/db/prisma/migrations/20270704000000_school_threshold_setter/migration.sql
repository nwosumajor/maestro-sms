-- Approving a payment-approval-threshold change sets the school's figure IN
-- THE APPROVAL'S OWN TRANSACTION — atomically, and without the privileged
-- database credential.
--
-- The approval's finalized hook wrote `school.paymentApprovalThresholdMinor`
-- through the privileged client, which commits on its own: the approval could
-- roll back with the threshold already moved (the same flaw the settlement
-- account had). And the internet-facing API no longer holds that credential at
-- all — privileged work runs on the worker — so the hook had nothing to write
-- with. The app role is SELECT-only on the global `school` table, rightly.
--
-- So: ONE narrow setter. SECURITY DEFINER, so it may write `school`; it writes
-- exactly one column, and only for the school the calling transaction is
-- scoped to (`app.current_school_id`) — the same school RLS already confines
-- that transaction to. A transaction for school A cannot move school B's
-- control through it.
CREATE OR REPLACE FUNCTION set_school_payment_approval_threshold(p_school uuid, p_minor integer)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_school IS NULL OR p_school IS DISTINCT FROM NULLIF(current_setting('app.current_school_id', true), '')::uuid THEN
    RAISE EXCEPTION 'set_school_payment_approval_threshold: not the school this transaction is scoped to' USING ERRCODE = '42501';
  END IF;
  -- NULL clears it back to the school's default.
  IF p_minor IS NOT NULL AND p_minor < 0 THEN
    RAISE EXCEPTION 'set_school_payment_approval_threshold: a threshold is a non-negative amount' USING ERRCODE = '22023';
  END IF;
  UPDATE "school" SET "paymentApprovalThresholdMinor" = p_minor, "updatedAt" = now() WHERE "id" = p_school;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'set_school_payment_approval_threshold: no such school' USING ERRCODE = 'P0002';
  END IF;
END
$$;

REVOKE ALL ON FUNCTION set_school_payment_approval_threshold(uuid, integer) FROM PUBLIC;
-- The app role is created before migrations in every environment (local init,
-- the cloud migrate task); Prisma's shadow database has no such role and skips.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'major_user') THEN
    GRANT EXECUTE ON FUNCTION set_school_payment_approval_threshold(uuid, integer) TO major_user;
  END IF;
END
$$;
