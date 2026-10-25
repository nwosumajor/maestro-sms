-- =============================================================================
-- 131: platform_held_receipt — school money the platform holds, outside a bill
-- =============================================================================
-- A school sees ONLY its own rows (it reads what the platform owes it). INSERT
-- by the rail that recorded the money, in the school's own transaction; UPDATE
-- of `platformReleaseId` alone, by the release (a trigger makes it write-once).
-- Never DELETE: it is a statement that money landed in the platform's account.
-- Sentinel: platform_held_receipt_update.
-- =============================================================================
ALTER TABLE "platform_held_receipt" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "platform_held_receipt" FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_held_receipt_select ON "platform_held_receipt" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY platform_held_receipt_insert ON "platform_held_receipt" FOR INSERT
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY platform_held_receipt_update ON "platform_held_receipt" FOR UPDATE
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid)
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT SELECT, INSERT ON "platform_held_receipt" TO major_user;
GRANT UPDATE ("platformReleaseId") ON "platform_held_receipt" TO major_user;
REVOKE DELETE, TRUNCATE ON "platform_held_receipt" FROM major_user;
