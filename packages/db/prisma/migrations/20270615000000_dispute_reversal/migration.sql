-- Finance stage 7b: a LOST chargeback is taken off the bills by a compensating
-- POSTED REFUND, written in the same transaction that records the outcome.
ALTER TABLE "payment_dispute" ADD COLUMN "reversalPaymentId" UUID;
ALTER TABLE "payment_dispute" ADD COLUMN "reversedMinor" INTEGER;
ALTER TABLE "payment_dispute" ADD COLUMN "reversedAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "payment_dispute_reversalPaymentId_key" ON "payment_dispute"("reversalPaymentId");
ALTER TABLE "payment_dispute" ADD CONSTRAINT "payment_dispute_reversalPaymentId_fkey"
  FOREIGN KEY ("reversalPaymentId") REFERENCES "payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ONCE REVERSED, THE OUTCOME STANDS. The ledger has already taken the money
-- off the bills; a later event that flipped the row to WON (or cleared the
-- link) would leave a dispute saying "kept" over a ledger saying "gone".
CREATE OR REPLACE FUNCTION payment_dispute_reversal_stands() RETURNS trigger AS $$
BEGIN
  IF OLD."reversalPaymentId" IS NOT NULL AND (
       NEW."reversalPaymentId" IS DISTINCT FROM OLD."reversalPaymentId"
    OR NEW."reversedMinor" IS DISTINCT FROM OLD."reversedMinor"
    OR NEW.status IS DISTINCT FROM OLD.status) THEN
    RAISE EXCEPTION 'dispute % was reversed on the ledger and its outcome cannot change', OLD."gatewayDisputeId" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER payment_dispute_reversal_stands
  BEFORE UPDATE ON "payment_dispute"
  FOR EACH ROW EXECUTE FUNCTION payment_dispute_reversal_stands();
