-- A reconciliation case awaiting a decision (a write-off, a shortfall close, or
-- a settlement file's confirmation) is found by its link to the request. Without
-- an index that lookup scanned every case the school ever had — a cost that grows
-- with the school's age. Partial: only the few cases with a decision pending are
-- indexed, so it stays tiny however many cases accumulate.
CREATE INDEX "reconciliation_case_writeOffRequestId_idx" ON "reconciliation_case" ("writeOffRequestId") WHERE "writeOffRequestId" IS NOT NULL;
