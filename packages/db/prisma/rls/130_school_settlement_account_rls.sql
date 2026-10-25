-- =============================================================================
-- 130: school_settlement_account — every settlement account a school has had
-- =============================================================================
-- A school sees and writes ONLY its own rows. INSERT (the approval records the
-- change) and UPDATE (applying it) — never DELETE: this is the history the
-- settlement pull maps old subaccount codes back to a school with.
-- Sentinel: school_settlement_account_update.
-- =============================================================================
ALTER TABLE "school_settlement_account" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "school_settlement_account" FORCE ROW LEVEL SECURITY;
CREATE POLICY school_settlement_account_select ON "school_settlement_account" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY school_settlement_account_insert ON "school_settlement_account" FOR INSERT
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY school_settlement_account_update ON "school_settlement_account" FOR UPDATE
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid)
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT SELECT, INSERT, UPDATE ON "school_settlement_account" TO major_user;
REVOKE DELETE, TRUNCATE ON "school_settlement_account" FROM major_user;
