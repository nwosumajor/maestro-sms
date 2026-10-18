-- =============================================================================
-- Payment allocations (finance stage 5a) — docs/plans/INVOICE-PAYMENT-EXTENSION.md §4.1
-- =============================================================================
-- A payment is money RECEIVED; an allocation is that money APPLIED to an
-- invoice. From this migration on, "paid" means the signed sum of an invoice's
-- allocations. Migration without a flag day:
--   1. create payment_allocation;
--   2. BACKFILL one allocation per POSTED payment (refunds negative) — so every
--      invoice's paid figure is unchanged, row for row;
--   3. enforce, at the database, that this stays true for every write after:
--      a DEFERRED constraint trigger checks at COMMIT that a POSTED payment's
--      allocations sum to its signed amount and that any other payment has none.
-- RLS for the table is prisma/rls/119_payment_allocation_rls.sql (append-only).
-- =============================================================================

-- CreateTable
CREATE TABLE "payment_allocation" (
    "id" UUID NOT NULL,
    "schoolId" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "invoiceId" UUID NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "reversesId" UUID,
    "reason" TEXT,
    "allocatedById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_allocation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "payment_allocation_schoolId_idx" ON "payment_allocation"("schoolId");

-- CreateIndex
CREATE INDEX "payment_allocation_schoolId_invoiceId_idx" ON "payment_allocation"("schoolId", "invoiceId");

-- CreateIndex
CREATE INDEX "payment_allocation_paymentId_idx" ON "payment_allocation"("paymentId");

-- CreateIndex
CREATE INDEX "payment_allocation_invoiceId_idx" ON "payment_allocation"("invoiceId");

-- AddForeignKey
ALTER TABLE "payment_allocation" ADD CONSTRAINT "payment_allocation_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_allocation" ADD CONSTRAINT "payment_allocation_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_allocation" ADD CONSTRAINT "payment_allocation_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Scalar references with DB foreign keys and no Prisma relation. RESTRICT: the
-- trail of where money went must never lose what it points at.
ALTER TABLE "payment_allocation" ADD CONSTRAINT "payment_allocation_allocatedById_fkey" FOREIGN KEY ("allocatedById") REFERENCES "user"("id") ON DELETE RESTRICT;
ALTER TABLE "payment_allocation" ADD CONSTRAINT "payment_allocation_reversesId_fkey" FOREIGN KEY ("reversesId") REFERENCES "payment_allocation"("id") ON DELETE RESTRICT;
CREATE INDEX "payment_allocation_allocatedById_idx" ON "payment_allocation"("allocatedById");
CREATE INDEX "payment_allocation_reversesId_idx" ON "payment_allocation"("reversesId") WHERE "reversesId" IS NOT NULL;
-- A row that moves nothing is not a record of anything.
ALTER TABLE "payment_allocation" ADD CONSTRAINT "payment_allocation_nonzero" CHECK ("amountMinor" <> 0);
-- A row can be reversed ONCE.
CREATE UNIQUE INDEX "payment_allocation_reversed_once_key" ON "payment_allocation"("reversesId") WHERE "reversesId" IS NOT NULL;

-- Every "net paid per invoice" aggregate reads this — the role
-- payment_posted_invoice_net_idx played for payments.
CREATE INDEX "allocation_invoice_net_idx" ON "payment_allocation" ("invoiceId") INCLUDE ("schoolId", "amountMinor");

-- -----------------------------------------------------------------------------
-- BACKFILL: one allocation per POSTED payment, to the invoice it names, signed
-- as every balance has always treated it (REFUND subtracts). After this, the
-- old definition (payments) and the new one (allocations) agree exactly.
-- -----------------------------------------------------------------------------
INSERT INTO "payment_allocation" ("id", "schoolId", "paymentId", "invoiceId", "amountMinor", "allocatedById", "createdAt", "reason")
SELECT gen_random_uuid(), p."schoolId", p."id", p."invoiceId",
       CASE WHEN p."kind" = 'REFUND' THEN -p."amountMinor" ELSE p."amountMinor" END,
       p."recordedById", p."createdAt", 'Backfilled: the invoice this payment was recorded against'
  FROM "payment" p
 WHERE p."status" = 'POSTED' AND p."amountMinor" <> 0;

-- -----------------------------------------------------------------------------
-- THE INVARIANT, AT COMMIT. Deferred, so a writer may insert the payment and
-- its allocations in any order within one transaction; checked once at the end
-- for every payment the transaction touched. SECURITY DEFINER, deliberately:
-- it only READS and RAISES, and it must see past the caller's RLS — under the
-- caller's policy another school's invoice is invisible, so a cross-tenant
-- allocation would find nothing to object to and pass.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION payment_allocation_balanced() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_pid uuid;
  v_status text;
  v_kind text;
  v_amount int;
  v_sum bigint;
  v_rows int;
BEGIN
  IF TG_TABLE_NAME = 'payment' THEN v_pid := NEW."id"; ELSE v_pid := NEW."paymentId"; END IF;
  SELECT "status"::text, "kind"::text, "amountMinor" INTO v_status, v_kind, v_amount FROM "payment" WHERE "id" = v_pid;
  SELECT COALESCE(SUM("amountMinor"), 0), count(*) INTO v_sum, v_rows FROM "payment_allocation" WHERE "paymentId" = v_pid;
  IF v_status = 'POSTED' THEN
    IF v_amount <> 0 AND v_sum <> (CASE WHEN v_kind = 'REFUND' THEN -v_amount ELSE v_amount END) THEN
      RAISE EXCEPTION 'payment % is POSTED for % (%) but its allocations sum to % — every posted payment must be fully allocated',
        v_pid, v_amount, v_kind, v_sum USING ERRCODE = '23514';
    END IF;
  ELSIF v_rows > 0 THEN
    RAISE EXCEPTION 'payment % is % but has % allocation(s) — only a POSTED payment moves an invoice''s balance',
      v_pid, v_status, v_rows USING ERRCODE = '23514';
  END IF;
  -- An allocation lands only on an invoice of the SAME school and the SAME
  -- currency as the payment's own invoice. There is no exchange rate in this
  -- platform: money is never applied across currencies, and never across tenants.
  -- NESTED, not `TG_TABLE_NAME = … AND EXISTS (…)`: PL/pgSQL evaluates the
  -- whole condition as one expression, so on a payment row it would touch
  -- NEW."paymentId", a field that row does not have.
  IF TG_TABLE_NAME = 'payment_allocation' THEN
    IF EXISTS (
      SELECT 1 FROM "payment" p
        JOIN "invoice" own ON own."id" = p."invoiceId"
        JOIN "invoice" tgt ON tgt."id" = NEW."invoiceId"
       WHERE p."id" = NEW."paymentId"
         AND (tgt."currency" <> own."currency" OR tgt."schoolId" <> p."schoolId" OR NEW."schoolId" <> p."schoolId")
    ) THEN
      RAISE EXCEPTION 'allocation % moves payment % onto an invoice of another currency or school', NEW."id", NEW."paymentId"
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER "payment_allocation_balanced_on_payment"
  AFTER INSERT OR UPDATE OF "status", "amountMinor", "kind" ON "payment"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION payment_allocation_balanced();
CREATE CONSTRAINT TRIGGER "payment_allocation_balanced_on_allocation"
  AFTER INSERT ON "payment_allocation"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION payment_allocation_balanced();
