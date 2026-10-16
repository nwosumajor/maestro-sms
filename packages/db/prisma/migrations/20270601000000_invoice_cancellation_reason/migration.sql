-- Finance stage 1 (docs/plans/INVOICE-PAYMENT-EXTENSION.md, finding F-1).
-- A cancelled invoice records WHEN and WHY. Both nullable: invoices cancelled
-- before this migration have neither, and saying so is more honest than
-- inventing a reason for them.
ALTER TABLE "invoice" ADD COLUMN "cancelledAt" TIMESTAMP(3);
ALTER TABLE "invoice" ADD COLUMN "cancellationReason" TEXT;
