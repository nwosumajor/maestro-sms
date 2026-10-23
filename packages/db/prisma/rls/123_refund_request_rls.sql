-- =============================================================================
-- 123: refund_request (finance stage 7a).
-- =============================================================================
-- INSERT + SELECT, and UPDATE on the PROGRESS columns only — a column-level
-- grant, so an UPDATE naming the amount, the payment, the invoice or the
-- reason is refused (42501) before any policy runs. Which transitions are
-- legal is the trigger in migration 20270613000000. No DELETE: a refund
-- request is a financial record, decided or not.
-- Sentinel: refund_request_update.
-- =============================================================================

ALTER TABLE "refund_request" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "refund_request" FORCE ROW LEVEL SECURITY;
CREATE POLICY refund_request_select ON "refund_request" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY refund_request_insert ON "refund_request" FOR INSERT
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY refund_request_update ON "refund_request" FOR UPDATE
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid)
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT SELECT, INSERT ON "refund_request" TO major_user;
GRANT UPDATE ("status", "approvalRequestId", "decidedById", "decidedAt", "processedById", "processingStartedAt",
              "processedAt", "payoutMethod", "payoutReference", "providerRefundId", "providerStatus", "attempts",
              "failedAt", "failureReason", "refundPaymentId", "cancelledById", "cancelledAt", "cancelReason",
              "updatedAt") ON "refund_request" TO major_user;
REVOKE DELETE, TRUNCATE ON "refund_request" FROM major_user;
