-- Finance stage 7b: "was this payment charged back?" is asked on every refund
-- screen and action. With only tenant-leading indexes it read every dispute the
-- school ever had and filtered — measured on 5,054 disputes in one school:
-- 136 buffers, 1.23 ms, growing with the school's history. By the payment:
-- 3 buffers, 0.17 ms, constant. (Also the referencing column for a purge.)
CREATE INDEX "payment_dispute_paymentId_idx" ON "payment_dispute"("paymentId");
