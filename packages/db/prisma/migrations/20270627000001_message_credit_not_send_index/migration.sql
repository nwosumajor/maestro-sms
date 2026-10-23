-- The operator's message-credits page reports each school's balance and its
-- lifetime purchased / sent / adjusted totals. It read them as one group-by over
-- every ledger row of every school on the page — and the ledger is one row per
-- message sent. Measured at five years of 500 messages a day (900,000 rows for
-- one school), app role, fleet-shaped statistics: 112-165 ms PER SCHOOL, 25
-- schools a page.
--
-- The balance is now checkpoint-bounded (0.4 ms) and SENT is derived exactly
-- from it (`credit-balance.ts`). What is left to sum is every reason EXCEPT
-- SEND — purchases, comps, refunds, checkpoints: a few rows a month. This index
-- holds only those, covering what the sum reads: 0.15 ms.
--
-- // GOTCHA: partial, so the query must state `reason <> 'SEND'` as a LITERAL.
-- // The page asks in raw SQL; through Prisma it would be a bind and unused.
CREATE INDEX IF NOT EXISTS "message_credit_entry_not_send_idx"
  ON "message_credit_entry" ("schoolId", reason) INCLUDE ("deltaCredits")
  WHERE reason <> 'SEND';
