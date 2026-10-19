-- Finance stage 7a: the hourly card-refund sweep reads only refunds IN FLIGHT.
--
-- Measured on a ten-year fixture (307,927 refund requests across 2,001 schools,
-- 50 in flight): with only the tenant-leading (schoolId, status, createdAt)
-- index, the sweep's fleet-wide `status = 'PROCESSING' ... ORDER BY
-- processingStartedAt` walked the whole index — 1,810 buffers, 10.7 ms, plus a
-- sort — a cost that grows with every refund the platform has EVER made. This
-- partial index holds only the in-flight rows, in the sweep's own order:
-- 7 buffers, 0.06 ms, no sort; the backlog count is served by it too.
-- (A partial index Prisma cannot express; noted on the model.)
CREATE INDEX "refund_request_in_flight_idx"
  ON "refund_request" ("processingStartedAt", "id")
  WHERE "status" = 'PROCESSING' AND "destinationType" = 'ORIGINAL_METHOD';
