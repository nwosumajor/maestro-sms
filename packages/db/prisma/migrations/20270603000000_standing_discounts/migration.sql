-- =============================================================================
-- Standing discounts + numbered credit notes (finance stage 3)
-- docs/plans/INVOICE-PAYMENT-EXTENSION.md §5.3, decision D3
-- =============================================================================
-- New tenant table: student_discount (RLS in prisma/rls/117_student_discount_rls.sql,
-- applied separately). invoice_line_item gains a NULLABLE link to the discount
-- a negative line applies; invoice_adjustment gains the credit-note number it
-- is given on approval. Every existing row is unchanged, with one backfill:
-- `approvedAt` on already-APPROVED adjustments, from `updatedAt` — an
-- adjustment row is updated exactly once, when it is decided, so that IS when.
-- Existing approved adjustments are NOT given credit-note numbers: a number
-- invented now would claim a sequence nobody issued at the time, so they print
-- as "approved before credit notes were numbered" instead.
-- =============================================================================


-- CreateEnum
CREATE TYPE "StudentDiscountType" AS ENUM ('FIXED', 'PERCENT', 'SIBLING', 'SCHOLARSHIP', 'STAFF_CHILD', 'WAIVER');

-- CreateEnum
CREATE TYPE "StudentDiscountStatus" AS ENUM ('PENDING_APPROVAL', 'ACTIVE', 'REJECTED', 'WITHDRAWN', 'ENDED');

-- AlterTable
ALTER TABLE "invoice_line_item" ADD COLUMN     "studentDiscountId" UUID;

-- AlterTable
ALTER TABLE "invoice_adjustment" ADD COLUMN     "approvedAt" TIMESTAMP(3),
ADD COLUMN     "creditNoteNumber" TEXT;

-- CreateTable
CREATE TABLE "student_discount" (
    "id" UUID NOT NULL,
    "schoolId" UUID NOT NULL,
    "studentId" UUID NOT NULL,
    "discountType" "StudentDiscountType" NOT NULL,
    "amountMinor" INTEGER,
    "percentBp" INTEGER,
    "maxAmountMinor" INTEGER,
    "currency" TEXT NOT NULL,
    "categoryId" UUID,
    "sessionId" UUID NOT NULL,
    "termId" UUID,
    "reason" TEXT NOT NULL,
    "evidence" TEXT,
    "status" "StudentDiscountStatus" NOT NULL DEFAULT 'PENDING_APPROVAL',
    "requestedById" UUID NOT NULL,
    "approvalRequestId" UUID,
    "approvedById" UUID,
    "approvedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "endedById" UUID,
    "endReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "student_discount_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "student_discount_schoolId_idx" ON "student_discount"("schoolId");

-- CreateIndex
CREATE INDEX "student_discount_schoolId_status_createdAt_id_idx" ON "student_discount"("schoolId", "status", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "student_discount_schoolId_studentId_idx" ON "student_discount"("schoolId", "studentId");

-- CreateIndex
CREATE INDEX "student_discount_studentId_idx" ON "student_discount"("studentId");

-- CreateIndex
CREATE INDEX "student_discount_sessionId_idx" ON "student_discount"("sessionId");

-- CreateIndex
CREATE INDEX "student_discount_termId_idx" ON "student_discount"("termId");

-- CreateIndex
CREATE INDEX "student_discount_categoryId_idx" ON "student_discount"("categoryId");

-- CreateIndex
CREATE INDEX "invoice_line_item_studentDiscountId_idx" ON "invoice_line_item"("studentDiscountId");

-- CreateIndex
CREATE UNIQUE INDEX "invoice_adjustment_schoolId_creditNoteNumber_key" ON "invoice_adjustment"("schoolId", "creditNoteNumber");

-- AddForeignKey
ALTER TABLE "student_discount" ADD CONSTRAINT "student_discount_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_discount" ADD CONSTRAINT "student_discount_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "academic_session"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_discount" ADD CONSTRAINT "student_discount_termId_fkey" FOREIGN KEY ("termId") REFERENCES "term"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_discount" ADD CONSTRAINT "student_discount_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "fee_category"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- -----------------------------------------------------------------------------
-- Scalar references with DB foreign keys and no Prisma relation. RESTRICT: a
-- financial record must never lose what it points at.
-- -----------------------------------------------------------------------------
ALTER TABLE "student_discount" ADD CONSTRAINT "student_discount_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "user"("id") ON DELETE RESTRICT;
ALTER TABLE "student_discount" ADD CONSTRAINT "student_discount_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "user"("id") ON DELETE RESTRICT;
ALTER TABLE "student_discount" ADD CONSTRAINT "student_discount_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "user"("id") ON DELETE RESTRICT;
ALTER TABLE "student_discount" ADD CONSTRAINT "student_discount_endedById_fkey" FOREIGN KEY ("endedById") REFERENCES "user"("id") ON DELETE RESTRICT;
ALTER TABLE "student_discount" ADD CONSTRAINT "student_discount_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "workflow_request"("id") ON DELETE RESTRICT;
ALTER TABLE "invoice_line_item" ADD CONSTRAINT "invoice_line_item_studentDiscountId_fkey" FOREIGN KEY ("studentDiscountId") REFERENCES "student_discount"("id") ON DELETE RESTRICT;

CREATE INDEX "student_discount_requestedById_idx" ON "student_discount"("requestedById");
CREATE INDEX "student_discount_approvedById_idx" ON "student_discount"("approvedById") WHERE "approvedById" IS NOT NULL;
CREATE INDEX "student_discount_endedById_idx" ON "student_discount"("endedById") WHERE "endedById" IS NOT NULL;
CREATE INDEX "student_discount_approvalRequestId_idx" ON "student_discount"("approvalRequestId") WHERE "approvalRequestId" IS NOT NULL;

-- -----------------------------------------------------------------------------
-- The SHAPE of a discount, at the database too (the service's
-- `studentDiscountProblems` is the readable copy). Basis points, never floats.
-- -----------------------------------------------------------------------------
ALTER TABLE "student_discount" ADD CONSTRAINT "student_discount_amount_positive"
  CHECK ("amountMinor" IS NULL OR "amountMinor" > 0);
ALTER TABLE "student_discount" ADD CONSTRAINT "student_discount_percent_range"
  CHECK ("percentBp" IS NULL OR ("percentBp" > 0 AND "percentBp" <= 10000));
ALTER TABLE "student_discount" ADD CONSTRAINT "student_discount_cap_positive"
  CHECK ("maxAmountMinor" IS NULL OR ("maxAmountMinor" > 0 AND "percentBp" IS NOT NULL));
ALTER TABLE "student_discount" ADD CONSTRAINT "student_discount_one_price"
  CHECK (
    ("discountType" = 'WAIVER' AND "amountMinor" IS NULL AND "percentBp" IS NULL)
    OR ("discountType" = 'FIXED' AND "amountMinor" IS NOT NULL AND "percentBp" IS NULL)
    OR ("discountType" = 'PERCENT' AND "percentBp" IS NOT NULL AND "amountMinor" IS NULL)
    OR ("discountType" IN ('SIBLING', 'SCHOLARSHIP', 'STAFF_CHILD') AND (("amountMinor" IS NULL) <> ("percentBp" IS NULL)))
  );

-- -----------------------------------------------------------------------------
-- THE SAME DISCOUNT CANNOT BE GRANTED TWICE. One live (pending or active)
-- discount per pupil, type, period and category — so two requests for "Ada's
-- sibling discount this session" cannot both be approved and both applied.
-- Different types stack (a sibling discount AND a scholarship) by design.
-- COALESCE because NULL is never equal to NULL in a unique index.
-- -----------------------------------------------------------------------------
CREATE UNIQUE INDEX "student_discount_live_key"
  ON "student_discount" (
    "studentId", "discountType", "sessionId",
    COALESCE("termId", '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE("categoryId", '00000000-0000-0000-0000-000000000000'::uuid)
  )
  WHERE "status" IN ('PENDING_APPROVAL', 'ACTIVE');

-- Decided adjustments: when they were decided (see the header).
UPDATE "invoice_adjustment" SET "approvedAt" = "updatedAt" WHERE "status" = 'APPROVED' AND "approvedAt" IS NULL;
