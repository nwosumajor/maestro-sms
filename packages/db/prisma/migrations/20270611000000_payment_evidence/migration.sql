-- Finance stage 6c: proof of payment attached to a payment keyed at the desk.
-- Policies + grants are in prisma/rls/122_payment_evidence_rls.sql.

-- CreateTable
CREATE TABLE "payment_evidence" (
    "id" UUID NOT NULL,
    "schoolId" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "fileKey" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "uploadedById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_evidence_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "payment_evidence_fileKey_key" ON "payment_evidence"("fileKey");

-- CreateIndex
CREATE INDEX "payment_evidence_schoolId_idx" ON "payment_evidence"("schoolId");

-- CreateIndex
CREATE INDEX "payment_evidence_paymentId_idx" ON "payment_evidence"("paymentId");

-- AddForeignKey
ALTER TABLE "payment_evidence" ADD CONSTRAINT "payment_evidence_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_evidence" ADD CONSTRAINT "payment_evidence_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Who attached it: scalar column + DB FK, no Prisma relation; indexed so a
-- user purge does not scan every piece of evidence per user deleted.
ALTER TABLE "payment_evidence" ADD CONSTRAINT "payment_evidence_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "payment_evidence_uploadedById_idx" ON "payment_evidence"("uploadedById");
