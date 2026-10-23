-- "SUCCEEDED exactly when a payment is named" (migration 20270604000000) is the
-- rule for an INVOICE checkout, whose money becomes a `payment` row. Every other
-- purpose records its money elsewhere — a credit entry, a subscription payment,
-- a form-fee stamp, a credit bundle — so it SUCCEEDS without one and never names
-- a payment. The invoice half is kept exactly as it was.
ALTER TABLE "payment_attempt" DROP CONSTRAINT "payment_attempt_settled_has_payment";
ALTER TABLE "payment_attempt" ADD CONSTRAINT "payment_attempt_settled_has_payment"
  CHECK (
    ("purpose" = 'INVOICE' AND ("status" = 'SUCCEEDED') = ("paymentId" IS NOT NULL))
    OR ("purpose" <> 'INVOICE' AND "paymentId" IS NULL)
  );
