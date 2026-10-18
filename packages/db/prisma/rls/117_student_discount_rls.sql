-- =============================================================================
-- 117: student_discount — standing discounts (finance stage 3).
-- =============================================================================
-- Standard tenant RLS. A financial record: no DELETE — a discount that should
-- not apply is WITHDRAWN (before a decision) or ENDED (after one), and the row
-- stays as the history of what the school gave away and who agreed it.
--
-- A DECIDED-AND-CLOSED row is frozen at the database: UPDATE is admitted only
-- on a row that is still PENDING_APPROVAL or ACTIVE, so a rejected, withdrawn
-- or ended discount cannot be quietly revived by a service that forgets.
-- Sentinel: student_discount_update.
-- =============================================================================

ALTER TABLE "student_discount" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "student_discount" FORCE ROW LEVEL SECURITY;
CREATE POLICY student_discount_select ON "student_discount" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY student_discount_insert ON "student_discount" FOR INSERT
  WITH CHECK (
    "schoolId" = current_setting('app.current_school_id', true)::uuid
    AND "status" = 'PENDING_APPROVAL'
  );
CREATE POLICY student_discount_update ON "student_discount" FOR UPDATE
  USING (
    "schoolId" = current_setting('app.current_school_id', true)::uuid
    AND "status" IN ('PENDING_APPROVAL', 'ACTIVE')
  )
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT SELECT, INSERT, UPDATE ON "student_discount" TO major_user;
REVOKE DELETE, TRUNCATE ON "student_discount" FROM major_user;
