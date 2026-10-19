-- Finance stage 5b: a payment recorded across several of a pupil's invoices
-- that is waiting for approval carries WHAT it was asked to pay; where its money
-- goes is decided at approval. Nullable — every existing payment is a
-- one-invoice payment and stays exactly as it is.
ALTER TABLE "payment" ADD COLUMN "allocationRequest" JSONB;
