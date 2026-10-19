-- A payment found by its GATEWAY REFERENCE alone — three readers, no index.
--
-- Measured on a ten-year fixture (2,391,900 payments across 2,001 schools):
--   - the dispute webhook's school lookup (privileged, fleet-wide) scanned
--     every payment on the platform for a reference it did not hold: 284 ms —
--     and EVERY subscription dispute misses this table before reaching its own;
--   - the daily reconciliation sweep's "which of these 300 settled charges do
--     we already have" scanned all of them: 740 ms;
--   - the dispute's in-school lookup (app role, under RLS) read the school's
--     391,500 payments to find one: 68 ms.
-- Each grows with the age of the platform or of the school. With this index:
-- 0.07, 0.08 and 0.08 ms. Plain column equality, so the app role can use it
-- under RLS (texteq is leakproof).
-- IF NOT EXISTS: on a large LIVE `payment` table, build this exact index by
-- hand first with CREATE INDEX CONCURRENTLY (no write lock; it cannot run
-- inside the migration's transaction), and this statement is then a no-op.
CREATE INDEX IF NOT EXISTS "payment_reference_idx" ON "payment" ("reference") WHERE "reference" IS NOT NULL;

-- The dispute lookup's last fallback: an admission form fee charged back.
-- Only paid form fees carry a reference, so the index holds only those.
CREATE INDEX IF NOT EXISTS "admission_application_formFeeRef_idx" ON "admission_application" ("formFeeRef") WHERE "formFeeRef" IS NOT NULL;
