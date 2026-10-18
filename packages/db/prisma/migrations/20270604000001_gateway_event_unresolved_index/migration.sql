-- The webhook inbox's work queue: deliveries that are FAILED or stuck, oldest
-- first. They are a handful at any moment; the table is two years of every
-- card webhook on the platform. Walking the general receivedAt index to find
-- them skipped ~75,000 processed rows per page at 3,000,000 deliveries (83 ms,
-- growing with traffic); this partial index holds ONLY the unresolved rows
-- (136 kB there, against 214 MB for the general one) and serves the page in
-- 5 ms. Prisma cannot express a partial index — it lives here only.
CREATE INDEX "gateway_event_unresolved_idx"
  ON "gateway_event" ("receivedAt", "id") INCLUDE ("status", "lastAttemptAt")
  WHERE "status" IN ('FAILED', 'PROCESSING', 'RECEIVED');
