-- =============================================================================
-- 116: fee schedules (finance stage 2) — fee_category, fee_schedule,
--      fee_schedule_item, fee_eligibility_rule, fee_generation_run,
--      document_sequence.
-- =============================================================================
-- Standard tenant RLS on every table. Financial records: no DELETE, with ONE
-- exception — an ITEM or RULE of a schedule that is still a DRAFT may be
-- removed, because a draft is somebody assembling a bill, not a bill. The
-- policy says so itself (the parent must be DRAFT), so the rule holds even if
-- a service forgets: once submitted, a schedule's items and rules are frozen at
-- the database, for UPDATE as well as DELETE.
-- Sentinel: document_sequence_update.
-- =============================================================================

-- fee_category ---------------------------------------------------------------
ALTER TABLE "fee_category" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "fee_category" FORCE ROW LEVEL SECURITY;
CREATE POLICY fee_category_select ON "fee_category" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY fee_category_insert ON "fee_category" FOR INSERT
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY fee_category_update ON "fee_category" FOR UPDATE
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid)
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT SELECT, INSERT, UPDATE ON "fee_category" TO major_user;
REVOKE DELETE, TRUNCATE ON "fee_category" FROM major_user;

-- fee_schedule ---------------------------------------------------------------
ALTER TABLE "fee_schedule" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "fee_schedule" FORCE ROW LEVEL SECURITY;
CREATE POLICY fee_schedule_select ON "fee_schedule" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY fee_schedule_insert ON "fee_schedule" FOR INSERT
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY fee_schedule_update ON "fee_schedule" FOR UPDATE
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid)
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT SELECT, INSERT, UPDATE ON "fee_schedule" TO major_user;
REVOKE DELETE, TRUNCATE ON "fee_schedule" FROM major_user;

-- fee_schedule_item ----------------------------------------------------------
ALTER TABLE "fee_schedule_item" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "fee_schedule_item" FORCE ROW LEVEL SECURITY;
CREATE POLICY fee_schedule_item_select ON "fee_schedule_item" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY fee_schedule_item_insert ON "fee_schedule_item" FOR INSERT
  WITH CHECK (
    "schoolId" = current_setting('app.current_school_id', true)::uuid
    AND EXISTS (SELECT 1 FROM "fee_schedule" s WHERE s.id = "scheduleId" AND s.status = 'DRAFT')
  );
CREATE POLICY fee_schedule_item_update ON "fee_schedule_item" FOR UPDATE
  USING (
    "schoolId" = current_setting('app.current_school_id', true)::uuid
    AND EXISTS (SELECT 1 FROM "fee_schedule" s WHERE s.id = "scheduleId" AND s.status = 'DRAFT')
  )
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY fee_schedule_item_delete ON "fee_schedule_item" FOR DELETE
  USING (
    "schoolId" = current_setting('app.current_school_id', true)::uuid
    AND EXISTS (SELECT 1 FROM "fee_schedule" s WHERE s.id = "scheduleId" AND s.status = 'DRAFT')
  );
GRANT SELECT, INSERT, UPDATE, DELETE ON "fee_schedule_item" TO major_user;
REVOKE TRUNCATE ON "fee_schedule_item" FROM major_user;

-- fee_eligibility_rule -------------------------------------------------------
ALTER TABLE "fee_eligibility_rule" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "fee_eligibility_rule" FORCE ROW LEVEL SECURITY;
CREATE POLICY fee_eligibility_rule_select ON "fee_eligibility_rule" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY fee_eligibility_rule_insert ON "fee_eligibility_rule" FOR INSERT
  WITH CHECK (
    "schoolId" = current_setting('app.current_school_id', true)::uuid
    AND EXISTS (SELECT 1 FROM "fee_schedule" s WHERE s.id = "scheduleId" AND s.status = 'DRAFT')
  );
CREATE POLICY fee_eligibility_rule_delete ON "fee_eligibility_rule" FOR DELETE
  USING (
    "schoolId" = current_setting('app.current_school_id', true)::uuid
    AND EXISTS (SELECT 1 FROM "fee_schedule" s WHERE s.id = "scheduleId" AND s.status = 'DRAFT')
  );
-- No UPDATE: a rule is replaced (delete + insert) while the schedule is a draft.
GRANT SELECT, INSERT, DELETE ON "fee_eligibility_rule" TO major_user;
REVOKE UPDATE, TRUNCATE ON "fee_eligibility_rule" FROM major_user;

-- fee_generation_run ---------------------------------------------------------
ALTER TABLE "fee_generation_run" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "fee_generation_run" FORCE ROW LEVEL SECURITY;
CREATE POLICY fee_generation_run_select ON "fee_generation_run" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY fee_generation_run_insert ON "fee_generation_run" FOR INSERT
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY fee_generation_run_update ON "fee_generation_run" FOR UPDATE
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid)
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT SELECT, INSERT, UPDATE ON "fee_generation_run" TO major_user;
REVOKE DELETE, TRUNCATE ON "fee_generation_run" FROM major_user;

-- document_sequence ----------------------------------------------------------
ALTER TABLE "document_sequence" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "document_sequence" FORCE ROW LEVEL SECURITY;
CREATE POLICY document_sequence_select ON "document_sequence" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY document_sequence_insert ON "document_sequence" FOR INSERT
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY document_sequence_update ON "document_sequence" FOR UPDATE
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid)
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT SELECT, INSERT, UPDATE ON "document_sequence" TO major_user;
REVOKE DELETE, TRUNCATE ON "document_sequence" FROM major_user;
