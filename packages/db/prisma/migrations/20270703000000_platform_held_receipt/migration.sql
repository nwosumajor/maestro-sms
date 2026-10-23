-- Money the platform holds for a school that is NOT a bill payment.
--
-- What the platform owes a school was "unreleased platform-settled PAYMENTS":
-- a card payment on a bill taken before the school had a settlement account.
-- Three other kinds of the school's money land in the platform's account and
-- were owed to nobody on any screen:
--   * an online PREPAYMENT (opened with no split, every one of them, until the
--     routing change — the pupil's credit read right, the school had no cash);
--   * a transfer into a pupil's dedicated account with no open bill, which
--     becomes CREDIT (an account made before the school registered a bank has
--     no split);
--   * an ADMISSION FORM FEE taken while the school had no subaccount.
-- None of them is a `payment` row (a credit entry, an application), so the
-- held figure could not see them. One row here per such charge, written in the
-- same transaction that records the money, discharged by the SAME release that
-- discharges held payments.
--
-- Its own table rather than a flag on the credit ledger: that ledger is
-- append-only and a release must stamp what it covers. Here a row is inserted
-- once and only `platformReleaseId` may ever change, once (trigger below).
CREATE TABLE "platform_held_receipt" (
  "id"                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "schoolId"          UUID NOT NULL REFERENCES "school"("id") ON DELETE RESTRICT,
  -- PREPAYMENT | TRANSFER_TO_CREDIT | ADMISSION_FORM_FEE
  "source"            TEXT NOT NULL,
  -- The gateway reference: one charge, one row (a webhook is retried).
  "reference"         TEXT NOT NULL,
  "currency"          TEXT NOT NULL,
  "amountMinor"       INTEGER NOT NULL,
  -- Who it was for, for the people reconciling it (a pupil, or an application).
  "studentId"         UUID REFERENCES "user"("id") ON DELETE RESTRICT,
  "applicationId"     UUID REFERENCES "admission_application"("id") ON DELETE RESTRICT,
  "receivedAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  -- The release that paid it over. NULL: still owed.
  "platformReleaseId" UUID REFERENCES "platform_settlement_release"("id") ON DELETE RESTRICT,
  "createdAt"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "platform_held_receipt_source_check" CHECK ("source" IN ('PREPAYMENT', 'TRANSFER_TO_CREDIT', 'ADMISSION_FORM_FEE')),
  CONSTRAINT "platform_held_receipt_amount_check" CHECK ("amountMinor" > 0),
  CONSTRAINT "platform_held_receipt_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$')
);
CREATE UNIQUE INDEX "platform_held_receipt_schoolId_reference_key" ON "platform_held_receipt" ("schoolId", "reference");
-- The held figure's read: only what is still owed, which stays small however
-- long the school has been here. Its predicate is stated as a LITERAL by the
-- reader (fees/held-settlement.ts), so the planner can use it under RLS.
CREATE INDEX "platform_held_receipt_unreleased_idx" ON "platform_held_receipt" ("schoolId") WHERE "platformReleaseId" IS NULL;
CREATE INDEX "platform_held_receipt_platformReleaseId_idx" ON "platform_held_receipt" ("platformReleaseId") WHERE "platformReleaseId" IS NOT NULL;
CREATE INDEX "platform_held_receipt_studentId_idx" ON "platform_held_receipt" ("studentId") WHERE "studentId" IS NOT NULL;
CREATE INDEX "platform_held_receipt_applicationId_idx" ON "platform_held_receipt" ("applicationId") WHERE "applicationId" IS NOT NULL;

-- Written once; the ONLY change ever allowed is a release stamping it, once.
CREATE OR REPLACE FUNCTION platform_held_receipt_release_once() RETURNS trigger AS $$
BEGIN
  IF OLD."platformReleaseId" IS NOT NULL THEN
    RAISE EXCEPTION 'platform_held_receipt % is already released', OLD."id" USING ERRCODE = '23514';
  END IF;
  IF NEW."platformReleaseId" IS NULL
     OR (NEW."id", NEW."schoolId", NEW."source", NEW."reference", NEW."currency", NEW."amountMinor", NEW."studentId", NEW."applicationId", NEW."receivedAt", NEW."createdAt")
        IS DISTINCT FROM
        (OLD."id", OLD."schoolId", OLD."source", OLD."reference", OLD."currency", OLD."amountMinor", OLD."studentId", OLD."applicationId", OLD."receivedAt", OLD."createdAt") THEN
    RAISE EXCEPTION 'platform_held_receipt may only be stamped with a release' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER platform_held_receipt_release_once BEFORE UPDATE ON "platform_held_receipt"
  FOR EACH ROW EXECUTE FUNCTION platform_held_receipt_release_once();

-- =============================================================================
-- Backfill: only what the CODE makes CERTAIN. The column on `payment` was
-- deliberately not backfilled by guess (20261206000000) — inventing a debt, or
-- re-asserting one already settled by hand, are both worse than a gap. These
-- rows are certain because the rail that took them had no split at all:
-- =============================================================================

-- A currency is the row's own, else the school's, else NGN for a school in the
-- platform's home country; anything else is left out rather than guessed.

-- (1) Online prepayments: `initPrepay` never passed a subaccount before the
-- routing change, so every PRE- charge settled to the platform.
INSERT INTO "platform_held_receipt" ("schoolId", "source", "reference", "currency", "amountMinor", "studentId", "receivedAt")
SELECT e."schoolId", 'PREPAYMENT', e."reference", COALESCE(UPPER(e."currency"), UPPER(s."currency"), CASE WHEN s."country" IS NULL OR s."country" = 'NG' THEN 'NGN' END), e."deltaMinor", e."studentId", e."createdAt"
  FROM "student_credit_entry" e
  JOIN "school" s ON s."id" = e."schoolId"
 WHERE e."reason" = 'PREPAYMENT' AND e."reference" LIKE 'PRE-%' AND e."deltaMinor" > 0
   -- Unless its checkout recorded a split to the school (opened under the rule).
   AND NOT EXISTS (SELECT 1 FROM "payment_attempt" att WHERE att."reference" = e."reference" AND att."splitTo" IS NOT NULL AND att."splitTo" <> 'PLATFORM') AND COALESCE(UPPER(e."currency"), UPPER(s."currency"), CASE WHEN s."country" IS NULL OR s."country" = 'NG' THEN 'NGN' END) IS NOT NULL
ON CONFLICT DO NOTHING;

-- (2) Dedicated-account transfers that became credit: every account was made
-- with no split (`student_virtual_account.splitTo` was backfilled PLATFORM for
-- exactly that reason), so their transfers settled to the platform.
INSERT INTO "platform_held_receipt" ("schoolId", "source", "reference", "currency", "amountMinor", "studentId", "receivedAt")
SELECT e."schoolId", 'TRANSFER_TO_CREDIT', e."reference", COALESCE(UPPER(e."currency"), UPPER(s."currency"), CASE WHEN s."country" IS NULL OR s."country" = 'NG' THEN 'NGN' END), e."deltaMinor", e."studentId", e."createdAt"
  FROM "student_credit_entry" e
  JOIN "school" s ON s."id" = e."schoolId"
 WHERE e."reason" = 'PREPAYMENT' AND e."reference" IS NOT NULL AND e."reference" NOT LIKE 'PRE-%'
   AND e."note" = 'Bank transfer (dedicated account) — no open invoice'
   -- Unless the pupil's account was made split to the school.
   AND NOT EXISTS (SELECT 1 FROM "student_virtual_account" va WHERE va."studentId" = e."studentId" AND va."splitTo" IS NOT NULL AND va."splitTo" <> 'PLATFORM')
   AND e."deltaMinor" > 0 AND COALESCE(UPPER(e."currency"), UPPER(s."currency"), CASE WHEN s."country" IS NULL OR s."country" = 'NG' THEN 'NGN' END) IS NOT NULL
ON CONFLICT DO NOTHING;

-- (3) The same transfers when they DID pay a bill are payments, and were marked
-- held only if the school had no subaccount at the time — but the account
-- had no split either way. Unreleased ones only: a released payment stays as
-- released.
UPDATE "payment" p SET "settledToPlatform" = true
 WHERE p."method" = 'BANK_TRANSFER' AND p."note" = 'Bank transfer (dedicated account)'
   AND p."settledToPlatform" = false AND p."platformReleaseId" IS NULL
   AND NOT EXISTS (
     SELECT 1 FROM "invoice" i JOIN "student_virtual_account" va ON va."studentId" = i."studentId"
      WHERE i."id" = p."invoiceId" AND va."splitTo" IS NOT NULL AND va."splitTo" <> 'PLATFORM');

-- (4) A Stripe (USD) charge never splits: it settles to the platform's Stripe
-- account. Certain where the checkout record says the provider was STRIPE.
UPDATE "payment" p SET "settledToPlatform" = true
  FROM "payment_attempt" a
 WHERE a."paymentId" = p."id" AND a."provider" = 'STRIPE'
   AND p."settledToPlatform" = false AND p."platformReleaseId" IS NULL;

-- (5) Admission form fees: certain where the checkout record says it went to
-- the platform, or where the school has NO subaccount today (a code is never
-- removed, so it never had one). A school that has one now and left no
-- checkout record is NOT guessed at.
INSERT INTO "platform_held_receipt" ("schoolId", "source", "reference", "currency", "amountMinor", "applicationId", "receivedAt")
SELECT a."schoolId", 'ADMISSION_FORM_FEE', a."formFeeRef",
       COALESCE(att."currency", UPPER(s."currency"), CASE WHEN s."country" IS NULL OR s."country" = 'NG' THEN 'NGN' END),
       a."formFeeMinor", a."id", a."formFeePaidAt"
  FROM "admission_application" a
  JOIN "school" s ON s."id" = a."schoolId"
  LEFT JOIN "payment_attempt" att ON att."reference" = a."formFeeRef" AND att."purpose" = 'ADMISSION_FORM'
 WHERE a."formFeePaidAt" IS NOT NULL AND a."formFeeRef" IS NOT NULL AND a."formFeeMinor" > 0
   AND (att."splitTo" = 'PLATFORM' OR (att."id" IS NULL AND s."paystackSubaccountCode" IS NULL))
   AND COALESCE(att."currency", UPPER(s."currency"), CASE WHEN s."country" IS NULL OR s."country" = 'NG' THEN 'NGN' END) IS NOT NULL
ON CONFLICT DO NOTHING;
