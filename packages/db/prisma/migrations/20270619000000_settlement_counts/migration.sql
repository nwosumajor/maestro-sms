-- Finance stage 7c: the settlements page's school-wide counts, bounded.
--
-- Counting every line the school ever settled by status was an index scan of
-- every line — 28.5 ms at ten years (195,469 lines), growing with every charge
-- ever settled, on every view of the page. A settlement's lines are written
-- once, with it, and never added to, so each settlement now carries how many it
-- has: the total is a sum over settlements (3.3 ms over 2,987), the EXCEPTIONS
-- are counted on a partial index that holds only them (0.28 ms), and "matched"
-- is the rest.
ALTER TABLE "settlement" ADD COLUMN "lineCount" INTEGER NOT NULL DEFAULT 0;
UPDATE "settlement" s SET "lineCount" = (SELECT count(*) FROM "settlement_transaction" t WHERE t."settlementId" = s.id);
CREATE INDEX IF NOT EXISTS "settlement_transaction_exception_idx" ON "settlement_transaction" ("schoolId", "matchStatus") WHERE "matchStatus" <> 'MATCHED';

-- The operator's held-settlement lists, paged in the order they are read:
-- open ones oldest first, resolved ones newest first. Resolved holds are kept
-- for the record and only grow.
CREATE INDEX IF NOT EXISTS "settlement_hold_open_idx" ON "settlement_hold" ("createdAt", "id") WHERE "resolvedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "settlement_hold_resolved_idx" ON "settlement_hold" ("resolvedAt" DESC, "id" DESC) WHERE "resolvedAt" IS NOT NULL;
