-- Every settlement account a school has had, and the state of the one being
-- applied (finance — subaccount lifecycle).
--
-- An approved settlement change used to create the Paystack subaccount INSIDE
-- the approval's database transaction, and write the school's new code through
-- a separate (privileged) connection that commits on its own. An external call
-- cannot be rolled back, so a failure after it left the school pointing at the
-- new account while the approval read "pending" — and approving again created a
-- SECOND subaccount. Each change also made a NEW subaccount and forgot the old
-- code, so a charge taken before the change and settled after it arrived under a
-- code no school owned, and the settlement pull held it as UNKNOWN_SUBACCOUNT.
--
-- Now an approval only records a row here (in its own transaction); the change
-- is applied to Paystack after it commits, retried until it lands, and every
-- code a school has had stays here for the pull to map back to the school.
CREATE TABLE "school_settlement_account" (
  "id"                 UUID PRIMARY KEY,
  "schoolId"           UUID NOT NULL REFERENCES "school"("id") ON DELETE RESTRICT,
  "provider"           TEXT NOT NULL DEFAULT 'PAYSTACK',
  -- The approved MONEY_CONTROL_CHANGE that asked for it (null: backfilled).
  "workflowRequestId"  UUID UNIQUE,
  -- PENDING (approved, not yet applied) | APPLIED | FAILED (will be retried) | SUPERSEDED (a later account replaced it)
  "status"             TEXT NOT NULL,
  "bankCode"           TEXT NOT NULL,
  "bankName"           TEXT,
  "accountLast4"       TEXT NOT NULL,
  "accountName"        TEXT,
  -- Held ENCRYPTED only until applied, then cleared: needed to retry, never after.
  "accountNumberEnc"   TEXT,
  -- The provider's code once applied. An update in place keeps the same code.
  "subaccountCode"     TEXT,
  "applyAttempts"      INTEGER NOT NULL DEFAULT 0,
  "lastError"          TEXT,
  "appliedAt"          TIMESTAMP(3),
  "createdAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"          TIMESTAMP(3) NOT NULL,
  CONSTRAINT "school_settlement_account_status_check" CHECK ("status" IN ('PENDING', 'APPLIED', 'FAILED', 'SUPERSEDED')),
  -- An applied account names its code; one not yet applied holds the number to apply.
  CONSTRAINT "school_settlement_account_shape_check" CHECK (
    ("status" IN ('APPLIED', 'SUPERSEDED') AND "subaccountCode" IS NOT NULL AND "accountNumberEnc" IS NULL)
    OR ("status" IN ('PENDING', 'FAILED') AND "accountNumberEnc" IS NOT NULL)
  )
);
CREATE INDEX "school_settlement_account_schoolId_idx" ON "school_settlement_account" ("schoolId");
-- The pull's map from a settlement's subaccount back to the school.
CREATE INDEX "school_settlement_account_subaccountCode_idx" ON "school_settlement_account" ("subaccountCode") WHERE "subaccountCode" IS NOT NULL;
-- At most ONE change being applied per school at a time.
CREATE UNIQUE INDEX "school_settlement_account_one_pending_key"
  ON "school_settlement_account" ("schoolId") WHERE "status" IN ('PENDING', 'FAILED');
-- The retry sweep's work: few rows, found without walking the history.
CREATE INDEX "school_settlement_account_due_idx"
  ON "school_settlement_account" ("updatedAt") WHERE "status" IN ('PENDING', 'FAILED');

-- Backfill: the account every school uses today is the history's first row.
INSERT INTO "school_settlement_account" ("id", "schoolId", "status", "bankCode", "bankName", "accountLast4", "subaccountCode", "appliedAt", "updatedAt")
SELECT gen_random_uuid(), s."id", 'APPLIED', COALESCE(s."settlementBankCode", ''), s."settlementBankName", COALESCE(s."settlementAccountLast4", ''), s."paystackSubaccountCode", now(), now()
  FROM "school" s WHERE s."paystackSubaccountCode" IS NOT NULL;
