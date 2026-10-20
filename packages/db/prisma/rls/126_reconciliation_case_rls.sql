-- =============================================================================
-- 126: reconciliation_case (finance stage 7d).
-- =============================================================================
-- INSERT + SELECT, and UPDATE on the OWNERSHIP and OUTCOME columns only — a
-- column-level grant, so an UPDATE naming the type, the figures, the reason or
-- what the case is about is refused (42501) before any policy runs: a
-- discrepancy that could be edited into agreement would prove nothing. Which
-- transitions are legal is the trigger in migration 20270620000000. No DELETE:
-- a case is a financial record, open or closed.
-- Sentinel: reconciliation_case_update.
-- =============================================================================

ALTER TABLE "reconciliation_case" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "reconciliation_case" FORCE ROW LEVEL SECURITY;
CREATE POLICY reconciliation_case_select ON "reconciliation_case" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY reconciliation_case_insert ON "reconciliation_case" FOR INSERT
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY reconciliation_case_update ON "reconciliation_case" FOR UPDATE
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid)
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT SELECT, INSERT ON "reconciliation_case" TO major_user;
GRANT UPDATE ("status", "assignedToId", "assignedAt", "resolution", "resolutionNote", "resolvedById", "resolvedAt",
              "writeOffRequestId", "updatedAt") ON "reconciliation_case" TO major_user;
REVOKE DELETE, TRUNCATE ON "reconciliation_case" FROM major_user;
