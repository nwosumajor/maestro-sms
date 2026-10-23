-- =============================================================================
-- 121: receipt VOID (finance stage 6b).
-- =============================================================================
-- Voiding is the one change a receipt allows, approved by a second fee approver
-- through the workflow engine. So the app role gets UPDATE on the four VOID
-- columns ONLY — a column-level grant, so an UPDATE naming the number, the
-- payment or the code is refused (42501) before any policy runs. The trigger in
-- migration 20270608000000 additionally refuses un-voiding, for every role.
-- Still no DELETE: a voided receipt stays, answering as VOID.
-- Sentinel: receipt_update.
-- =============================================================================

CREATE POLICY receipt_update ON "receipt" FOR UPDATE
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid)
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT UPDATE ("status", "voidedAt", "voidReason", "voidedById") ON "receipt" TO major_user;
