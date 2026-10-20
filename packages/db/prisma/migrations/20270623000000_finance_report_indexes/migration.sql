-- Finance stage 8d: the reports read a PERIOD, and a period must be an index
-- range, not a scan of every bill the school ever issued.
--
-- Measured at ten years (405,000 invoices, one school), as the app role: the
-- invoice register over an EMPTY month took 345 ms and fee-category
-- performance 267 ms — each a scan of every bill. "Issued" is the issue time,
-- or the creation time for a bill recorded before issue times existed.
--
-- // GOTCHA: an index ON THE EXPRESSION COALESCE("issuedAt","createdAt") was
-- // built first and did NOT help: under row-level security a predicate that is
-- // not provably leakproof is applied AFTER the policy, so the index answered
-- // the school id alone (405,000 rows) and the date range filtered the heap.
-- // Postgres treats COALESCE as possibly leaky. Plain column comparisons are
-- // leakproof, so the reports ask "issued in range, OR never issued and
-- // created in range" — two partial indexes, one BitmapOr: 0.18 ms a month.
CREATE INDEX IF NOT EXISTS "invoice_issued_at_idx" ON "invoice" ("schoolId", "issuedAt") WHERE status <> 'DRAFT' AND "issuedAt" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "invoice_unissued_created_idx" ON "invoice" ("schoolId", "createdAt") WHERE status <> 'DRAFT' AND "issuedAt" IS NULL;
-- Payment methods read money PAID in the period: posted payments by paid time.
CREATE INDEX IF NOT EXISTS "payment_posted_paid_at_idx" ON "payment" ("schoolId", "paidAt") WHERE status = 'POSTED';
-- Outstanding by class reads EVERY open bill of the school. It is 3% of a
-- ten-year school's bills (13,500 of 405,000) and was found by a scan of all of
-- them: 249 ms warm, 632 ms cold. A partial index holding only the OPEN bills,
-- covering what the report reads, makes it an index-only read: 3.7 ms.
CREATE INDEX IF NOT EXISTS "invoice_open_cover_idx" ON "invoice" ("schoolId") INCLUDE ("id", "studentId", currency, "dueDate", "totalMinor", "termId") WHERE status IN ('ISSUED', 'PARTIALLY_PAID');
