-- =============================================================================
-- Payment attempts + the webhook inbox (finance stage 4)
-- docs/plans/INVOICE-PAYMENT-EXTENSION.md §5.4, §6.3, §6.6
-- =============================================================================
-- New tenant table: payment_attempt (RLS in prisma/rls/118_payment_attempt_rls.sql,
-- applied separately). gateway_event gains PROCESSING columns, all nullable or
-- defaulted, so every existing row is unchanged and reads as "evidence only"
-- (status NULL). The evidence columns stay immutable to the app role; 118
-- grants UPDATE on the processing columns alone.
-- =============================================================================

-- AlterTable
ALTER TABLE "gateway_event" ADD COLUMN     "attemptCount" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "failureReason" TEXT,
ADD COLUMN     "lastAttemptAt" TIMESTAMP(3),
ADD COLUMN     "payloadHash" TEXT,
ADD COLUMN     "processedAt" TIMESTAMP(3),
ADD COLUMN     "providerEventId" TEXT,
ADD COLUMN     "status" TEXT;

-- CreateTable
CREATE TABLE "payment_attempt" (
    "id" UUID NOT NULL,
    "schoolId" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "idempotencyKey" TEXT,
    "invoiceId" UUID NOT NULL,
    "payerId" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "invoiceAmountMinor" INTEGER NOT NULL,
    "chargedMinor" INTEGER NOT NULL,
    "platformFeeMinor" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'CREATED',
    "authorizationUrl" TEXT,
    "failureReason" TEXT,
    "expiresAt" TIMESTAMP(3),
    "paymentId" UUID,
    "settledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_attempt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "payment_attempt_reference_key" ON "payment_attempt"("reference");

-- CreateIndex
CREATE INDEX "payment_attempt_schoolId_idx" ON "payment_attempt"("schoolId");

-- CreateIndex
CREATE INDEX "payment_attempt_schoolId_invoiceId_createdAt_idx" ON "payment_attempt"("schoolId", "invoiceId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "payment_attempt_invoiceId_idx" ON "payment_attempt"("invoiceId");

-- CreateIndex
CREATE INDEX "payment_attempt_payerId_idx" ON "payment_attempt"("payerId");

-- CreateIndex
CREATE INDEX "payment_attempt_paymentId_idx" ON "payment_attempt"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX "payment_attempt_schoolId_idempotencyKey_key" ON "payment_attempt"("schoolId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "gateway_event_status_receivedAt_idx" ON "gateway_event"("status", "receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "gateway_event_gateway_providerEventId_key" ON "gateway_event"("gateway", "providerEventId");

-- AddForeignKey
ALTER TABLE "payment_attempt" ADD CONSTRAINT "payment_attempt_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Scalar references with DB foreign keys and no Prisma relation. RESTRICT: an
-- attempt is a record of an instruction given to a payment provider.
ALTER TABLE "payment_attempt" ADD CONSTRAINT "payment_attempt_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "invoice"("id") ON DELETE RESTRICT;
ALTER TABLE "payment_attempt" ADD CONSTRAINT "payment_attempt_payerId_fkey" FOREIGN KEY ("payerId") REFERENCES "user"("id") ON DELETE RESTRICT;
ALTER TABLE "payment_attempt" ADD CONSTRAINT "payment_attempt_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "payment"("id") ON DELETE RESTRICT;

-- The SHAPE of an attempt, at the database too.
ALTER TABLE "payment_attempt" ADD CONSTRAINT "payment_attempt_status_known"
  CHECK ("status" IN ('CREATED', 'PENDING', 'SUCCEEDED', 'FAILED'));
ALTER TABLE "payment_attempt" ADD CONSTRAINT "payment_attempt_amounts"
  CHECK ("invoiceAmountMinor" > 0 AND "chargedMinor" >= "invoiceAmountMinor" AND "platformFeeMinor" >= 0);
-- A SUCCEEDED attempt names the payment it became; nothing else may.
ALTER TABLE "payment_attempt" ADD CONSTRAINT "payment_attempt_settled_has_payment"
  CHECK (("status" = 'SUCCEEDED') = ("paymentId" IS NOT NULL));

ALTER TABLE "gateway_event" ADD CONSTRAINT "gateway_event_status_known"
  CHECK ("status" IS NULL OR "status" IN ('RECEIVED', 'PROCESSING', 'PROCESSED', 'FAILED'));

-- ONE CHECKOUT BEING OPENED AT A TIME, per invoice and payer — at the
-- database, not by a lock somebody can remove: two clicks that race both pass
-- any read, and only an index makes the second insert fail. Answered as the
-- same 409 the read gives. A CREATED attempt left by a process that died is
-- closed (FAILED) by the next opener before it inserts, so this never blocks a
-- payer for ever.
CREATE UNIQUE INDEX "payment_attempt_one_opening_key"
  ON "payment_attempt" ("invoiceId", "payerId") WHERE "status" = 'CREATED';
