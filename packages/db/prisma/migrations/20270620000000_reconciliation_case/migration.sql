-- Finance stage 7d: reconciliation cases — a settled line the ledger does not
-- explain, or a card payment no settlement has covered, owned and aged until a
-- person closes it, the ledger catches up, or two people write it off.
-- Policies + grants are in prisma/rls/126_reconciliation_case_rls.sql.

CREATE TABLE "reconciliation_case" (
    "id" UUID NOT NULL,
    "schoolId" UUID NOT NULL,
    "number" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "settlementTransactionId" UUID,
    "paymentId" UUID,
    "reference" TEXT,
    "currency" TEXT NOT NULL,
    "expectedMinor" INTEGER,
    "actualMinor" INTEGER NOT NULL,
    "differenceMinor" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "openedById" UUID,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "assignedToId" UUID,
    "assignedAt" TIMESTAMP(3),
    "resolution" TEXT,
    "resolutionNote" TEXT,
    "resolvedById" UUID,
    "resolvedAt" TIMESTAMP(3),
    "writeOffRequestId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "reconciliation_case_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "reconciliation_case_type_known" CHECK ("type" IN ('AMOUNT_MISMATCH','NOT_POSTED','CURRENCY_MISMATCH','DUPLICATE','UNMATCHED','UNSETTLED')),
    CONSTRAINT "reconciliation_case_status_known" CHECK ("status" IN ('OPEN','ASSIGNED','RESOLVED','WRITTEN_OFF')),
    CONSTRAINT "reconciliation_case_resolution_known" CHECK ("resolution" IS NULL OR "resolution" IN ('EXPLAINED','LEDGER_CORRECTED','PROVIDER_CORRECTED','MATCHED','SUPERSEDED','WRITTEN_OFF')),
    CONSTRAINT "reconciliation_case_difference_nonneg" CHECK ("differenceMinor" >= 0),
    -- A case is about SOMETHING: a settled line, or (unsettled) a payment.
    CONSTRAINT "reconciliation_case_about" CHECK (("type" = 'UNSETTLED' AND "paymentId" IS NOT NULL AND "settlementTransactionId" IS NULL)
                                               OR ("type" <> 'UNSETTLED' AND "settlementTransactionId" IS NOT NULL)),
    -- Assigned means somebody; closed means somebody said how.
    CONSTRAINT "reconciliation_case_assigned_has_owner" CHECK ("status" <> 'ASSIGNED' OR "assignedToId" IS NOT NULL),
    CONSTRAINT "reconciliation_case_closed_has_outcome" CHECK ("status" IN ('OPEN','ASSIGNED') OR ("resolution" IS NOT NULL AND "resolvedAt" IS NOT NULL AND "resolvedById" IS NOT NULL))
);

CREATE UNIQUE INDEX "reconciliation_case_schoolId_number_key" ON "reconciliation_case"("schoolId", "number");
CREATE INDEX "reconciliation_case_settlementTransactionId_idx" ON "reconciliation_case"("settlementTransactionId");
CREATE INDEX "reconciliation_case_paymentId_idx" ON "reconciliation_case"("paymentId");
-- At most ONE live case per settled line, and per unsettled payment: the
-- reconciliation's own idempotency (a re-match or a second press opens nothing).
CREATE UNIQUE INDEX "reconciliation_case_open_line_key" ON "reconciliation_case"("settlementTransactionId") WHERE "status" IN ('OPEN','ASSIGNED') AND "settlementTransactionId" IS NOT NULL;
CREATE UNIQUE INDEX "reconciliation_case_open_unsettled_key" ON "reconciliation_case"("paymentId") WHERE "status" IN ('OPEN','ASSIGNED') AND "type" = 'UNSETTLED';
-- The open queue (oldest first) and the closed record (newest first), each
-- holding only its own rows, so neither grows with the other.
CREATE INDEX "reconciliation_case_open_idx" ON "reconciliation_case"("schoolId", "createdAt", "id") WHERE "status" IN ('OPEN','ASSIGNED');
CREATE INDEX "reconciliation_case_closed_idx" ON "reconciliation_case"("schoolId", "resolvedAt" DESC, "id" DESC) WHERE "status" IN ('RESOLVED','WRITTEN_OFF');

ALTER TABLE "reconciliation_case" ADD CONSTRAINT "reconciliation_case_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "reconciliation_case" ADD CONSTRAINT "reconciliation_case_settlementTransactionId_fkey" FOREIGN KEY ("settlementTransactionId") REFERENCES "settlement_transaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "reconciliation_case" ADD CONSTRAINT "reconciliation_case_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- People: scalar columns + DB FKs, each indexed so a user purge does not scan
-- every case per user deleted.
ALTER TABLE "reconciliation_case" ADD CONSTRAINT "reconciliation_case_openedById_fkey" FOREIGN KEY ("openedById") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "reconciliation_case" ADD CONSTRAINT "reconciliation_case_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "reconciliation_case" ADD CONSTRAINT "reconciliation_case_resolvedById_fkey" FOREIGN KEY ("resolvedById") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "reconciliation_case_openedById_idx" ON "reconciliation_case"("openedById") WHERE "openedById" IS NOT NULL;
CREATE INDEX "reconciliation_case_assignedToId_idx" ON "reconciliation_case"("schoolId", "assignedToId") WHERE "assignedToId" IS NOT NULL;
CREATE INDEX "reconciliation_case_resolvedById_idx" ON "reconciliation_case"("resolvedById") WHERE "resolvedById" IS NOT NULL;

-- THE STATE MACHINE, AT THE DATABASE. A closed case never changes again — its
-- outcome is the record — and the only moves are into ownership, between
-- owners, back to unowned, and out to a close.
CREATE OR REPLACE FUNCTION reconciliation_case_transition() RETURNS trigger AS $$
BEGIN
  IF OLD.status IN ('RESOLVED', 'WRITTEN_OFF') THEN
    RAISE EXCEPTION 'reconciliation case % is % and cannot change', OLD.number, OLD.status USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = OLD.status
  OR (OLD.status = 'OPEN'     AND NEW.status IN ('ASSIGNED', 'RESOLVED', 'WRITTEN_OFF'))
  OR (OLD.status = 'ASSIGNED' AND NEW.status IN ('OPEN', 'RESOLVED', 'WRITTEN_OFF')) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'reconciliation case % cannot move from % to %', OLD.number, OLD.status, NEW.status USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER reconciliation_case_transition
  BEFORE UPDATE ON "reconciliation_case"
  FOR EACH ROW EXECUTE FUNCTION reconciliation_case_transition();

-- BACKFILL, once: settled lines recorded before cases existed (stage 7c) get
-- their case here, so no re-match ever has to search for lines without one.
-- Numbered from each school's own RECON_CASE sequence in the current year
-- (formatDocumentNumber: RC-<year>-<6 digits>), the sequence advanced to match.
DO $$
DECLARE
  sch RECORD;
  yr INTEGER := extract(year FROM now())::int;
  base INTEGER;
BEGIN
  FOR sch IN
    SELECT t."schoolId", count(*)::int AS n
      FROM settlement_transaction t
     WHERE t."matchStatus" IN ('AMOUNT_MISMATCH','NOT_POSTED','CURRENCY_MISMATCH','DUPLICATE','UNMATCHED')
       AND NOT EXISTS (SELECT 1 FROM reconciliation_case c WHERE c."settlementTransactionId" = t.id)
     GROUP BY t."schoolId"
  LOOP
    INSERT INTO document_sequence (id, "schoolId", kind, prefix, year, "nextValue", "updatedAt")
    VALUES (gen_random_uuid(), sch."schoolId", 'RECON_CASE', 'RC', yr, 1 + sch.n, now())
    ON CONFLICT ("schoolId", kind) DO UPDATE SET
      "nextValue" = CASE WHEN document_sequence.year = EXCLUDED.year THEN document_sequence."nextValue" + sch.n ELSE 1 + sch.n END,
      year = EXCLUDED.year, "updatedAt" = now()
    RETURNING "nextValue" - sch.n INTO base;
    INSERT INTO reconciliation_case (id, "schoolId", number, type, "settlementTransactionId", "paymentId", reference, currency,
                                     "expectedMinor", "actualMinor", "differenceMinor", reason, "createdAt", "updatedAt")
    SELECT gen_random_uuid(), t."schoolId",
           'RC-' || yr || '-' || lpad((base + t.rn - 1)::text, 6, '0'),
           t."matchStatus", t.id, t."matchedPaymentId", t."providerReference", t.currency,
           t."expectedMinor", t."amountMinor",
           CASE WHEN t."matchStatus" = 'AMOUNT_MISMATCH' THEN abs(COALESCE(t."expectedMinor", 0) - t."amountMinor") ELSE abs(t."amountMinor") END,
           'Opened when reconciliation cases were introduced, for ' || t."providerReference" || ' (' || lower(replace(t."matchStatus", '_', ' ')) || ').',
           now(), now()
      FROM (SELECT x.*, row_number() OVER (ORDER BY x."createdAt", x.id) AS rn
              FROM settlement_transaction x
             WHERE x."schoolId" = sch."schoolId"
               AND x."matchStatus" IN ('AMOUNT_MISMATCH','NOT_POSTED','CURRENCY_MISMATCH','DUPLICATE','UNMATCHED')
               AND NOT EXISTS (SELECT 1 FROM reconciliation_case c WHERE c."settlementTransactionId" = x.id)) t;
  END LOOP;
END $$;
