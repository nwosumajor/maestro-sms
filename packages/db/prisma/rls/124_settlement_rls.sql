-- =============================================================================
-- 124: settlement_import, settlement, settlement_transaction (finance stage 7c).
-- =============================================================================
-- What a provider reports is a record: the import and the settlement are
-- INSERT + SELECT only, and a settled charge's figures never change. The MATCH
-- of a charge may — a payment the reconciliation sweep posts later turns an
-- UNMATCHED line MATCHED — so the app role holds UPDATE on the four match
-- columns ALONE (column-level grant: an UPDATE naming an amount is refused,
-- 42501, before any policy runs). No DELETE anywhere.
-- Sentinel: settlement_transaction_update.
-- =============================================================================

ALTER TABLE "settlement_import" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "settlement_import" FORCE ROW LEVEL SECURITY;
CREATE POLICY settlement_import_select ON "settlement_import" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY settlement_import_insert ON "settlement_import" FOR INSERT
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT SELECT, INSERT ON "settlement_import" TO major_user;
REVOKE UPDATE, DELETE, TRUNCATE ON "settlement_import" FROM major_user;

ALTER TABLE "settlement" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "settlement" FORCE ROW LEVEL SECURITY;
CREATE POLICY settlement_select ON "settlement" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY settlement_insert ON "settlement" FOR INSERT
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT SELECT, INSERT ON "settlement" TO major_user;
REVOKE UPDATE, DELETE, TRUNCATE ON "settlement" FROM major_user;

ALTER TABLE "settlement_transaction" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "settlement_transaction" FORCE ROW LEVEL SECURITY;
CREATE POLICY settlement_transaction_select ON "settlement_transaction" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY settlement_transaction_insert ON "settlement_transaction" FOR INSERT
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY settlement_transaction_update ON "settlement_transaction" FOR UPDATE
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid)
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT SELECT, INSERT ON "settlement_transaction" TO major_user;
GRANT UPDATE ("matchStatus", "matchedPaymentId", "expectedMinor", "matchedAt") ON "settlement_transaction" TO major_user;
REVOKE DELETE, TRUNCATE ON "settlement_transaction" FROM major_user;
