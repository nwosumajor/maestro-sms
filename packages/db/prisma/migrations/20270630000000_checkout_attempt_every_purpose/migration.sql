-- Every hosted checkout gets the stage-4 record, not only an invoice payment.
--
-- Subscription renewals, add-ons and true-ups, a parent's PREPAYMENT, a school's
-- MESSAGE-CREDIT bundle and an applicant's ADMISSION FORM fee all asked the
-- provider for a checkout with no record first: a double click or a retry opened
-- a second live link (both payable), a provider timeout left no trace, and the
-- reference was minted on the fly. A checkout is now a `payment_attempt` with a
-- PURPOSE and the thing it pays for (`subjectKey`); the invoice path is unchanged.
ALTER TABLE "payment_attempt" ADD COLUMN "purpose" TEXT NOT NULL DEFAULT 'INVOICE';
ALTER TABLE "payment_attempt" ADD COLUMN "subjectKey" TEXT;
ALTER TABLE "payment_attempt" ALTER COLUMN "invoiceId" DROP NOT NULL;
-- An admission applicant has no account: the payer is unknown, never invented.
ALTER TABLE "payment_attempt" ALTER COLUMN "payerId" DROP NOT NULL;

ALTER TABLE "payment_attempt" ADD CONSTRAINT "payment_attempt_purpose_check"
  CHECK ("purpose" IN ('INVOICE', 'SUBSCRIPTION', 'PREPAY', 'MESSAGE_CREDITS', 'ADMISSION_FORM'));
-- An INVOICE checkout keeps every guarantee it had: a bill and a payer. Any other
-- purpose names what it pays for and is never tied to a bill.
ALTER TABLE "payment_attempt" ADD CONSTRAINT "payment_attempt_purpose_shape_check"
  CHECK (
    ("purpose" = 'INVOICE' AND "invoiceId" IS NOT NULL AND "payerId" IS NOT NULL)
    OR ("purpose" <> 'INVOICE' AND "invoiceId" IS NULL AND "subjectKey" IS NOT NULL)
  );

-- ONE checkout being opened at a time per thing paid for and payer — at the
-- database, as the invoice path has (payment_attempt_one_opening_key). A missing
-- payer (the public form) is one payer: COALESCE, since NULLs never collide.
CREATE UNIQUE INDEX "payment_attempt_one_opening_other_key"
  ON "payment_attempt" ("schoolId", "purpose", "subjectKey", COALESCE("payerId", '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE "status" = 'CREATED' AND "purpose" <> 'INVOICE';
-- The hand-back lookup: a few rows per thing paid for, however many checkouts
-- a school opens over the years.
CREATE INDEX "payment_attempt_subject_idx"
  ON "payment_attempt" ("schoolId", "purpose", "subjectKey", "createdAt" DESC)
  WHERE "purpose" <> 'INVOICE';
