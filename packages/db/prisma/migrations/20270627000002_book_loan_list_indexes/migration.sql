-- The library desk's loan list: newest first by default, filterable by status,
-- with an overdue view (ISSUED and past due, oldest due first), each with a
-- total. Only (schoolId) and (schoolId, borrowerId) served it, so every page and
-- every count read the school's whole lending history and sorted it.
-- Measured at ten years (200,000 loans, one school, among 50 others), app role:
-- default page 36 ms, status page/count 24 ms, overdue page/count 25 ms.
--
-- `status` is TEXT, so equality is leakproof and usable as an index condition
-- under RLS — through Prisma, no literals needed (unlike the enum cases).
-- After: default page 0.18 ms, status page 0.18 ms / count 4.6 ms, overdue
-- 0.33 ms / 0.17 ms (ISSUED is only the books out today). The unfiltered TOTAL
-- is still a count of every loan (25 ms at 200,000): the one lifetime pass the
-- page keeps, so it can say how many there are.
CREATE INDEX IF NOT EXISTS "book_loan_schoolId_issuedAt_id_idx" ON "book_loan" ("schoolId", "issuedAt", "id");
CREATE INDEX IF NOT EXISTS "book_loan_schoolId_status_issuedAt_id_idx" ON "book_loan" ("schoolId", "status", "issuedAt", "id");
