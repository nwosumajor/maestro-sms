-- The late-fee sweep: "open, overdue, and not yet charged a late fee".
--
-- "Not yet charged" is the absence of a line item whose description starts
-- with the marker. The sweep's BACKLOG COUNT answered that by hashing every
-- line item the school had ever billed. Measured at ten years (405,000 bills,
-- 1.2M line items, one school), as the app role on a generic plan: 445 ms per
-- capped school per night, and growing with the school's age. The page read
-- beside it, 162 ms.
--
-- The marker lines are a sliver of all lines, so a partial index holding only
-- them makes the anti-join a probe of that sliver: count 445 ms -> 15 ms, page
-- 162 ms -> 15 ms (the page's own share came from stating the statuses as
-- literals, which lets it read `invoice_open_cover_idx`).
--
-- // GOTCHA: Postgres uses a partial index only when it can PROVE the query
-- // implies the predicate, and a bound parameter proves nothing. The sweep
-- // therefore inlines the pattern as a literal (`LATE_FEE_LINE_PATTERN` in
-- // fee-ops.service.ts), spelled EXACTLY as below. Change one, change both;
-- // `late-fee-sweep-reaches-every-invoice.spec.ts` fails if they part.
CREATE INDEX IF NOT EXISTS "invoice_line_item_late_fee_idx"
  ON "invoice_line_item" ("invoiceId")
  WHERE description LIKE 'Late payment fee%';
