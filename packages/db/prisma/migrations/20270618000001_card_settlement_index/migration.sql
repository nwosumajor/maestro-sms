-- Finance stage 7c: "which card payments has the provider not been seen to
-- settle?" — a school's card payments in a bounded window, by day.
--
-- Measured on a ten-year fixture (196,220 Paystack card payments in one school,
-- 194,256 settlement lines): reading every card payment since the first pulled
-- settlement was a sequential scan, 1.48 s for a page and 1.36 s for the count,
-- growing with the school's age. Bounded to the last 90 days and served by this
-- index, the WORST window (a whole term's 6,874 card payments) is 43 ms and
-- 36 ms. IF NOT EXISTS: on a large live table, build it CONCURRENTLY first.
CREATE INDEX IF NOT EXISTS "payment_card_settlement_idx" ON "payment" ("schoolId", "paidAt")
  WHERE "method" = 'CARD' AND "manual" = false AND "kind" = 'PAYMENT' AND "status" = 'POSTED';
