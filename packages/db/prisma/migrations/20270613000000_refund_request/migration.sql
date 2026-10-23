-- Finance stage 7a: refund requests — named against the payment they return,
-- held as a reservation while open, posted to the ledger only once paid out.
-- Policies + grants are in prisma/rls/123_refund_request_rls.sql.

-- CreateTable
CREATE TABLE "refund_request" (
    "id" UUID NOT NULL,
    "schoolId" UUID NOT NULL,
    "number" TEXT NOT NULL,
    "paymentId" UUID NOT NULL,
    "invoiceId" UUID NOT NULL,
    "studentId" UUID NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "destinationType" TEXT NOT NULL,
    "maskedDestination" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "requestedById" UUID NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'REQUESTED',
    "approvalRequestId" UUID,
    "decidedById" UUID,
    "decidedAt" TIMESTAMP(3),
    "processedById" UUID,
    "processingStartedAt" TIMESTAMP(3),
    "processedAt" TIMESTAMP(3),
    "payoutMethod" TEXT,
    "payoutReference" TEXT,
    "providerRefundId" TEXT,
    "providerStatus" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "failedAt" TIMESTAMP(3),
    "failureReason" TEXT,
    "refundPaymentId" UUID,
    "cancelledById" UUID,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "refund_request_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "refund_request_amount_positive" CHECK ("amountMinor" > 0),
    CONSTRAINT "refund_request_status_known" CHECK ("status" IN ('REQUESTED','APPROVED','PROCESSING','PROCESSED','FAILED','REJECTED','CANCELLED')),
    CONSTRAINT "refund_request_destination_known" CHECK ("destinationType" IN ('MANUAL','ORIGINAL_METHOD'))
);

CREATE UNIQUE INDEX "refund_request_schoolId_number_key" ON "refund_request"("schoolId", "number");
CREATE UNIQUE INDEX "refund_request_schoolId_idempotencyKey_key" ON "refund_request"("schoolId", "idempotencyKey");
CREATE INDEX "refund_request_schoolId_status_createdAt_idx" ON "refund_request"("schoolId", "status", "createdAt");
CREATE INDEX "refund_request_paymentId_idx" ON "refund_request"("paymentId");
CREATE INDEX "refund_request_invoiceId_idx" ON "refund_request"("invoiceId");
-- One ledger row is the outcome of at most one request.
CREATE UNIQUE INDEX "refund_request_refundPaymentId_key" ON "refund_request"("refundPaymentId") WHERE "refundPaymentId" IS NOT NULL;

ALTER TABLE "refund_request" ADD CONSTRAINT "refund_request_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "refund_request" ADD CONSTRAINT "refund_request_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "refund_request" ADD CONSTRAINT "refund_request_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "refund_request" ADD CONSTRAINT "refund_request_refundPaymentId_fkey" FOREIGN KEY ("refundPaymentId") REFERENCES "payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- People: scalar columns + DB FKs, no Prisma relations; each indexed so a user
-- purge does not scan every refund per user deleted.
ALTER TABLE "refund_request" ADD CONSTRAINT "refund_request_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "refund_request" ADD CONSTRAINT "refund_request_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "refund_request" ADD CONSTRAINT "refund_request_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "refund_request" ADD CONSTRAINT "refund_request_processedById_fkey" FOREIGN KEY ("processedById") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "refund_request" ADD CONSTRAINT "refund_request_cancelledById_fkey" FOREIGN KEY ("cancelledById") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "refund_request_studentId_idx" ON "refund_request"("studentId");
CREATE INDEX "refund_request_requestedById_idx" ON "refund_request"("requestedById");
CREATE INDEX "refund_request_decidedById_idx" ON "refund_request"("decidedById") WHERE "decidedById" IS NOT NULL;
CREATE INDEX "refund_request_processedById_idx" ON "refund_request"("processedById") WHERE "processedById" IS NOT NULL;
CREATE INDEX "refund_request_cancelledById_idx" ON "refund_request"("cancelledById") WHERE "cancelledById" IS NOT NULL;

-- THE STATE MACHINE, AT THE DATABASE. The service is the only writer, and it
-- is still only one door: this refuses any other transition for every role, so
-- a processed refund cannot be reopened and a rejected one cannot be paid.
-- A row may be updated in place (same status) — progress fields while
-- PROCESSING — but a terminal row never changes again.
CREATE OR REPLACE FUNCTION refund_request_transition() RETURNS trigger AS $$
BEGIN
  IF OLD.status IN ('PROCESSED', 'REJECTED', 'CANCELLED') THEN
    RAISE EXCEPTION 'refund request % is % and cannot change', OLD.number, OLD.status USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF (OLD.status = 'REQUESTED'  AND NEW.status IN ('APPROVED', 'REJECTED', 'CANCELLED'))
  OR (OLD.status = 'APPROVED'   AND NEW.status IN ('PROCESSING', 'PROCESSED', 'CANCELLED'))
  OR (OLD.status = 'PROCESSING' AND NEW.status IN ('PROCESSED', 'FAILED'))
  OR (OLD.status = 'FAILED'     AND NEW.status IN ('PROCESSING', 'PROCESSED', 'CANCELLED')) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'refund request % cannot move from % to %', OLD.number, OLD.status, NEW.status USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER refund_request_transition
  BEFORE UPDATE ON "refund_request"
  FOR EACH ROW EXECUTE FUNCTION refund_request_transition();
