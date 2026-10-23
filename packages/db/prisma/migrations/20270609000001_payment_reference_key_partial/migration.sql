-- One charge, one payment (stage 4) — but only among payments that STAND. A
-- REJECTED payment held (invoiceId, reference) for ever, so a cashier whose
-- slip was rejected for a mistyped amount could never record the corrected
-- payment against the same slip on the same bill. Gateway payments are never
-- REJECTED, so the webhook's idempotency is unchanged. Same name, so nothing
-- that refers to it moves.
DROP INDEX IF EXISTS "payment_invoiceId_reference_key";
CREATE UNIQUE INDEX "payment_invoiceId_reference_key"
  ON "payment" ("invoiceId", "reference")
  WHERE "status" <> 'REJECTED';
