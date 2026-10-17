-- =============================================================================
-- Fee schedules (finance stage 2) — docs/plans/INVOICE-PAYMENT-EXTENSION.md §5
-- =============================================================================
-- New tenant tables: fee_category, fee_schedule, fee_schedule_item,
-- fee_eligibility_rule, fee_generation_run, document_sequence. RLS for all of
-- them is in prisma/rls/116_fee_schedule_rls.sql (applied separately).
-- invoice / invoice_line_item gain NULLABLE link + snapshot columns, so every
-- existing row is unchanged.
-- =============================================================================

-- CreateEnum
CREATE TYPE "FeeScheduleStatus" AS ENUM ('DRAFT', 'UNDER_REVIEW', 'APPROVED', 'PUBLISHED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "FeeEligibilityKind" AS ENUM ('CLASS', 'LEVEL', 'STREAM', 'BOARDING', 'ROUTE', 'NEW_STUDENT', 'STUDENT');

-- CreateEnum
CREATE TYPE "FeeGenerationRunStatus" AS ENUM ('RUNNING', 'COMPLETED', 'FAILED');

-- AlterTable
ALTER TABLE "invoice" ADD COLUMN     "academicSessionId" UUID,
ADD COLUMN     "generationRunId" UUID,
ADD COLUMN     "scheduleId" UUID,
ADD COLUMN     "scheduleLineageId" UUID,
ADD COLUMN     "termId" UUID;

-- AlterTable
ALTER TABLE "invoice_line_item" ADD COLUMN     "allocationPriority" INTEGER,
ADD COLUMN     "feeScheduleItemId" UUID,
ADD COLUMN     "refundable" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "fee_category" (
    "id" UUID NOT NULL,
    "schoolId" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fee_category_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fee_schedule" (
    "id" UUID NOT NULL,
    "schoolId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "sessionId" UUID NOT NULL,
    "termId" UUID,
    "currency" TEXT NOT NULL,
    "dueDate" DATE NOT NULL,
    "status" "FeeScheduleStatus" NOT NULL DEFAULT 'DRAFT',
    "version" INTEGER NOT NULL DEFAULT 1,
    "lineageId" UUID NOT NULL,
    "supersedesId" UUID,
    "createdById" UUID NOT NULL,
    "approvalRequestId" UUID,
    "submittedAt" TIMESTAMP(3),
    "approvedAt" TIMESTAMP(3),
    "approvedById" UUID,
    "publishedAt" TIMESTAMP(3),
    "publishedById" UUID,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fee_schedule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fee_schedule_item" (
    "id" UUID NOT NULL,
    "schoolId" UUID NOT NULL,
    "scheduleId" UUID NOT NULL,
    "categoryId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "mandatory" BOOLEAN NOT NULL DEFAULT true,
    "refundable" BOOLEAN NOT NULL DEFAULT true,
    "allocationPriority" INTEGER NOT NULL DEFAULT 100,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fee_schedule_item_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fee_eligibility_rule" (
    "id" UUID NOT NULL,
    "schoolId" UUID NOT NULL,
    "scheduleId" UUID NOT NULL,
    "scheduleItemId" UUID,
    "kind" "FeeEligibilityKind" NOT NULL,
    "value" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fee_eligibility_rule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fee_generation_run" (
    "id" UUID NOT NULL,
    "schoolId" UUID NOT NULL,
    "scheduleId" UUID NOT NULL,
    "status" "FeeGenerationRunStatus" NOT NULL DEFAULT 'RUNNING',
    "issue" BOOLEAN NOT NULL DEFAULT false,
    "studentsTotal" INTEGER NOT NULL DEFAULT 0,
    "created" INTEGER NOT NULL DEFAULT 0,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    "skippedDetail" JSONB NOT NULL DEFAULT '[]',
    "failedDetail" JSONB NOT NULL DEFAULT '[]',
    "error" TEXT,
    "startedById" UUID NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "heartbeatAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "fee_generation_run_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "document_sequence" (
    "id" UUID NOT NULL,
    "schoolId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "prefix" TEXT NOT NULL DEFAULT 'INV',
    "year" INTEGER NOT NULL,
    "nextValue" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "document_sequence_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "document_sequence_schoolId_kind_key" ON "document_sequence"("schoolId", "kind");

-- CreateIndex
CREATE INDEX "fee_category_schoolId_idx" ON "fee_category"("schoolId");

-- CreateIndex
CREATE UNIQUE INDEX "fee_category_schoolId_code_key" ON "fee_category"("schoolId", "code");

-- CreateIndex
CREATE INDEX "fee_schedule_schoolId_idx" ON "fee_schedule"("schoolId");

-- CreateIndex
CREATE INDEX "fee_schedule_schoolId_status_idx" ON "fee_schedule"("schoolId", "status");

-- CreateIndex
CREATE INDEX "fee_schedule_sessionId_idx" ON "fee_schedule"("sessionId");

-- CreateIndex
CREATE INDEX "fee_schedule_termId_idx" ON "fee_schedule"("termId");

-- CreateIndex
CREATE UNIQUE INDEX "fee_schedule_schoolId_lineageId_version_key" ON "fee_schedule"("schoolId", "lineageId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "fee_schedule_schoolId_name_version_key" ON "fee_schedule"("schoolId", "name", "version");

-- CreateIndex
CREATE INDEX "fee_schedule_item_schoolId_idx" ON "fee_schedule_item"("schoolId");

-- CreateIndex
CREATE INDEX "fee_schedule_item_scheduleId_idx" ON "fee_schedule_item"("scheduleId");

-- CreateIndex
CREATE INDEX "fee_schedule_item_categoryId_idx" ON "fee_schedule_item"("categoryId");

-- CreateIndex
CREATE INDEX "fee_eligibility_rule_schoolId_idx" ON "fee_eligibility_rule"("schoolId");

-- CreateIndex
CREATE INDEX "fee_eligibility_rule_scheduleId_idx" ON "fee_eligibility_rule"("scheduleId");

-- CreateIndex
CREATE INDEX "fee_eligibility_rule_scheduleItemId_idx" ON "fee_eligibility_rule"("scheduleItemId");

-- CreateIndex
CREATE INDEX "fee_generation_run_schoolId_idx" ON "fee_generation_run"("schoolId");

-- CreateIndex
CREATE INDEX "fee_generation_run_scheduleId_startedAt_idx" ON "fee_generation_run"("scheduleId", "startedAt" DESC);

-- CreateIndex
CREATE INDEX "invoice_scheduleId_idx" ON "invoice"("scheduleId");

-- CreateIndex
CREATE INDEX "invoice_generationRunId_idx" ON "invoice"("generationRunId");

-- AddForeignKey
ALTER TABLE "fee_category" ADD CONSTRAINT "fee_category_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_schedule" ADD CONSTRAINT "fee_schedule_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_schedule" ADD CONSTRAINT "fee_schedule_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "academic_session"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_schedule" ADD CONSTRAINT "fee_schedule_termId_fkey" FOREIGN KEY ("termId") REFERENCES "term"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_schedule_item" ADD CONSTRAINT "fee_schedule_item_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_schedule_item" ADD CONSTRAINT "fee_schedule_item_scheduleId_fkey" FOREIGN KEY ("scheduleId") REFERENCES "fee_schedule"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_schedule_item" ADD CONSTRAINT "fee_schedule_item_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "fee_category"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_eligibility_rule" ADD CONSTRAINT "fee_eligibility_rule_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_eligibility_rule" ADD CONSTRAINT "fee_eligibility_rule_scheduleId_fkey" FOREIGN KEY ("scheduleId") REFERENCES "fee_schedule"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_eligibility_rule" ADD CONSTRAINT "fee_eligibility_rule_scheduleItemId_fkey" FOREIGN KEY ("scheduleItemId") REFERENCES "fee_schedule_item"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_generation_run" ADD CONSTRAINT "fee_generation_run_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_generation_run" ADD CONSTRAINT "fee_generation_run_scheduleId_fkey" FOREIGN KEY ("scheduleId") REFERENCES "fee_schedule"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_sequence" ADD CONSTRAINT "document_sequence_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- -----------------------------------------------------------------------------
-- Scalar references with DB foreign keys and no Prisma relation (the documented
-- pattern that keeps the User and Invoice models lean). RESTRICT throughout: a
-- financial record must never lose what it points at.
-- -----------------------------------------------------------------------------
ALTER TABLE "fee_schedule" ADD CONSTRAINT "fee_schedule_lineageId_fkey" FOREIGN KEY ("lineageId") REFERENCES "fee_schedule"("id") ON DELETE RESTRICT;
ALTER TABLE "fee_schedule" ADD CONSTRAINT "fee_schedule_supersedesId_fkey" FOREIGN KEY ("supersedesId") REFERENCES "fee_schedule"("id") ON DELETE RESTRICT;
ALTER TABLE "fee_schedule" ADD CONSTRAINT "fee_schedule_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "user"("id") ON DELETE RESTRICT;
ALTER TABLE "fee_schedule" ADD CONSTRAINT "fee_schedule_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "user"("id") ON DELETE RESTRICT;
ALTER TABLE "fee_schedule" ADD CONSTRAINT "fee_schedule_publishedById_fkey" FOREIGN KEY ("publishedById") REFERENCES "user"("id") ON DELETE RESTRICT;
ALTER TABLE "fee_schedule" ADD CONSTRAINT "fee_schedule_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "workflow_request"("id") ON DELETE RESTRICT;
ALTER TABLE "fee_generation_run" ADD CONSTRAINT "fee_generation_run_startedById_fkey" FOREIGN KEY ("startedById") REFERENCES "user"("id") ON DELETE RESTRICT;

ALTER TABLE "invoice" ADD CONSTRAINT "invoice_academicSessionId_fkey" FOREIGN KEY ("academicSessionId") REFERENCES "academic_session"("id") ON DELETE RESTRICT;
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_termId_fkey" FOREIGN KEY ("termId") REFERENCES "term"("id") ON DELETE RESTRICT;
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_scheduleId_fkey" FOREIGN KEY ("scheduleId") REFERENCES "fee_schedule"("id") ON DELETE RESTRICT;
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_scheduleLineageId_fkey" FOREIGN KEY ("scheduleLineageId") REFERENCES "fee_schedule"("id") ON DELETE RESTRICT;
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_generationRunId_fkey" FOREIGN KEY ("generationRunId") REFERENCES "fee_generation_run"("id") ON DELETE RESTRICT;
ALTER TABLE "invoice_line_item" ADD CONSTRAINT "invoice_line_item_feeScheduleItemId_fkey" FOREIGN KEY ("feeScheduleItemId") REFERENCES "fee_schedule_item"("id") ON DELETE RESTRICT;

-- Indexes on the referencing columns the Prisma schema does not already index
-- (FK enforcement supplies no schoolId, so a tenant-leading index cannot serve it).
CREATE INDEX "fee_schedule_lineageId_idx" ON "fee_schedule"("lineageId");
CREATE INDEX "fee_schedule_supersedesId_idx" ON "fee_schedule"("supersedesId") WHERE "supersedesId" IS NOT NULL;
CREATE INDEX "fee_schedule_approvalRequestId_idx" ON "fee_schedule"("approvalRequestId") WHERE "approvalRequestId" IS NOT NULL;
CREATE INDEX "invoice_line_item_feeScheduleItemId_idx" ON "invoice_line_item"("feeScheduleItemId") WHERE "feeScheduleItemId" IS NOT NULL;

-- -----------------------------------------------------------------------------
-- DUPLICATE GENERATION IS IMPOSSIBLE, NOT MERELY CHECKED.
-- At most ONE live (non-cancelled) invoice per pupil per schedule LINEAGE —
-- keyed on the lineage rather than the version, so a pupil billed under
-- version 1 is not billed again when version 2 is published. A cancelled bill
-- does not count: cancelling is how a school says "not this one", and the
-- service decides (and reports) whether a re-run may bill that pupil again.
-- Prisma cannot express a partial unique index; it lives here only.
-- -----------------------------------------------------------------------------
CREATE UNIQUE INDEX "invoice_schedule_lineage_student_live_key"
  ON "invoice"("scheduleLineageId", "studentId")
  WHERE "scheduleLineageId" IS NOT NULL AND "status" <> 'CANCELLED';
