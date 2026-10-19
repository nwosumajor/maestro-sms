-- Finance stage 6a: a RECEIPT is a stored document, not a number derived at
-- render time. Policies + grants are in prisma/rls/120_receipt_rls.sql.

-- CreateTable
CREATE TABLE "receipt" (
    "id" UUID NOT NULL,
    "schoolId" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "number" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ISSUED',
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "issuedById" UUID NOT NULL,
    "verificationCode" TEXT NOT NULL,
    "voidedAt" TIMESTAMP(3),
    "voidReason" TEXT,
    "voidedById" UUID,

    CONSTRAINT "receipt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "receipt_verificationCode_key" ON "receipt"("verificationCode");

-- CreateIndex
CREATE INDEX "receipt_schoolId_idx" ON "receipt"("schoolId");

-- CreateIndex
CREATE INDEX "receipt_paymentId_idx" ON "receipt"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX "receipt_schoolId_number_key" ON "receipt"("schoolId", "number");

-- AddForeignKey
ALTER TABLE "receipt" ADD CONSTRAINT "receipt_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "receipt" ADD CONSTRAINT "receipt_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Who issued / voided it: scalar column + DB FK, no Prisma relation (the
-- pattern that keeps the User model lean). Indexed so a user purge is not a
-- sequential scan of every receipt per user deleted.
ALTER TABLE "receipt" ADD CONSTRAINT "receipt_issuedById_fkey" FOREIGN KEY ("issuedById") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "receipt" ADD CONSTRAINT "receipt_voidedById_fkey" FOREIGN KEY ("voidedById") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "receipt_issuedById_idx" ON "receipt"("issuedById");

-- ONE ISSUED receipt per payment. A voided one stays beside its replacement,
-- so the number a family holds is never reused and never silently replaced.
-- Prisma cannot express a partial index; it lives here.
CREATE UNIQUE INDEX "receipt_one_issued_per_payment" ON "receipt"("paymentId") WHERE "status" = 'ISSUED';

-- A status is one of two, and VOID always says when, why and by whom.
ALTER TABLE "receipt" ADD CONSTRAINT "receipt_status_check" CHECK ("status" IN ('ISSUED', 'VOID'));
ALTER TABLE "receipt" ADD CONSTRAINT "receipt_void_is_complete" CHECK (
  ("status" = 'ISSUED' AND "voidedAt" IS NULL AND "voidReason" IS NULL AND "voidedById" IS NULL)
  OR ("status" = 'VOID' AND "voidedAt" IS NOT NULL AND "voidReason" IS NOT NULL AND "voidedById" IS NOT NULL)
);

-- BACKFILL: every money-received payment already posted gets the receipt it
-- has always been printed with. The NUMBER is the one the PDF derived —
-- `RCP-<createdAt YYYYMMDD>-<first 8 of id>` — because that is what the payer
-- holds; re-numbering history would make every printed receipt disagree with
-- the record. (The journal CSV derived it from `paidAt`, so for a backdated
-- payment the two disagreed; the PDF's is the one a family was handed.)
-- The verification code is 12 upper-case hex characters: every hex digit is in
-- the receipt-code alphabet (Crockford base32 without I/L/O/U), so a backfilled
-- code verifies exactly like a new one.
INSERT INTO "receipt" ("id", "schoolId", "paymentId", "number", "status", "issuedAt", "issuedById", "verificationCode")
SELECT
  gen_random_uuid(),
  p."schoolId",
  p."id",
  'RCP-' || to_char(p."createdAt", 'YYYYMMDD') || '-' || upper(substr(p."id"::text, 1, 8)),
  'ISSUED',
  p."createdAt",
  COALESCE(p."approvedById", p."recordedById"),
  upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12))
FROM "payment" p
WHERE p."status" = 'POSTED' AND p."kind" = 'PAYMENT';
