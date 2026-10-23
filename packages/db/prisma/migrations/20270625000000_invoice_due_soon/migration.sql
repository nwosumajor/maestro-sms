-- "Your bill is due in three days" (finance stage 8e), sent ONCE per bill.
--
-- `dueSoonNotifiedAt` is stamped only after a family was actually told, so a
-- bill whose pupil has no guardian linked stays eligible (and is counted as
-- unreachable) rather than being marked done for nobody.
ALTER TABLE "invoice" ADD COLUMN "dueSoonNotifiedAt" TIMESTAMP(3);

-- The sweep reads open, un-notified bills by due day, oldest first. A partial
-- index on exactly that predicate (the predicate proof works under RLS; the
-- ordering column then leads), so the daily read stays a range scan however
-- many years of bills a school holds.
CREATE INDEX IF NOT EXISTS "invoice_due_soon_idx" ON "invoice" ("schoolId", "dueDate", "id")
  WHERE "dueSoonNotifiedAt" IS NULL AND "status" IN ('ISSUED', 'PARTIALLY_PAID');
