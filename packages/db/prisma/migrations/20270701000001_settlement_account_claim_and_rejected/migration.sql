-- Applying a settlement change happens OUTSIDE a transaction (it calls the
-- provider), so two appliers — the post-approval apply, the retry sweep, the
-- school's own Retry button — must not call the provider at once: a CLAIM with a
-- short lease decides who does. And a change the provider definitely REFUSED is
-- terminal: retrying it hourly would fail for ever and block the next request.
ALTER TABLE "school_settlement_account" ADD COLUMN "claimedUntil" TIMESTAMP(3);
ALTER TABLE "school_settlement_account" DROP CONSTRAINT "school_settlement_account_status_check";
ALTER TABLE "school_settlement_account" ADD CONSTRAINT "school_settlement_account_status_check"
  CHECK ("status" IN ('PENDING', 'APPLIED', 'FAILED', 'REJECTED', 'SUPERSEDED'));
ALTER TABLE "school_settlement_account" DROP CONSTRAINT "school_settlement_account_shape_check";
ALTER TABLE "school_settlement_account" ADD CONSTRAINT "school_settlement_account_shape_check" CHECK (
  ("status" IN ('APPLIED', 'SUPERSEDED') AND "subaccountCode" IS NOT NULL AND "accountNumberEnc" IS NULL)
  OR ("status" IN ('PENDING', 'FAILED') AND "accountNumberEnc" IS NOT NULL)
  -- Refused: nothing was made, and the number is not kept.
  OR ("status" = 'REJECTED' AND "accountNumberEnc" IS NULL)
);
