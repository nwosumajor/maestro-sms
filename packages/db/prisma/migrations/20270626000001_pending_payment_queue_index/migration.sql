-- The maker-checker approver queue: PENDING_APPROVAL payments, oldest first,
-- paged and counted.
--
-- `payment_schoolId_status_idx` looks like it answers this and does not. Under
-- row-level security a predicate that is not leakproof is applied AFTER the
-- policy, and enum equality is not leakproof — so `status` can never be an
-- index condition there. The index narrowed to the school and the page then
-- FILTERED every payment the school ever took, and sorted what was left.
-- Measured at ten years (391,900 payments, 200 pending, one school), as the
-- app role on a generic plan: page 116 ms, count 29 ms — on every load of the
-- queue, growing with the school's age, not with the queue.
--
-- A partial index holding only the pending rows, ordered as the queue is read:
-- page 116 ms -> 0.2 ms, count 29 ms -> 0.2 ms (both Index Only Scans).
--
-- // GOTCHA: as with every partial index here, the query must STATE the
-- // predicate — `listPendingPayments` sends `status = 'PENDING_APPROVAL'` as a
-- // literal; through Prisma it would be a parameter and the index unused.
CREATE INDEX IF NOT EXISTS "payment_pending_queue_idx"
  ON "payment" ("schoolId", "createdAt", "id")
  WHERE status = 'PENDING_APPROVAL';
