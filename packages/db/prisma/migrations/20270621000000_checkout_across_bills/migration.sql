-- Finance stage 8b: one online checkout across several of a pupil's bills.
--
-- The checkout is an ordinary charge named against the FIRST bill; the attempt
-- records every bill it covers, in the order the payer chose. Settlement reads
-- this — never the gateway's metadata — to spread the money, on every door that
-- posts a charge (webhook, verify-on-return, reconciliation sweep). Empty means
-- the one bill the attempt names, as every attempt before this.
ALTER TABLE "payment_attempt" ADD COLUMN "spreadInvoiceIds" UUID[] NOT NULL DEFAULT '{}';

-- What a checkout covers is fixed when it opens: settlement trusts it, so no
-- UPDATE may rewrite it afterwards (the app role's grant on this table is
-- table-wide, for the progress columns).
CREATE OR REPLACE FUNCTION payment_attempt_spread_fixed() RETURNS trigger AS $$
BEGIN
  IF NEW."spreadInvoiceIds" IS DISTINCT FROM OLD."spreadInvoiceIds" THEN
    RAISE EXCEPTION 'the bills a checkout covers cannot change after it opens (attempt %)', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER payment_attempt_spread_fixed
  BEFORE UPDATE ON "payment_attempt"
  FOR EACH ROW EXECUTE FUNCTION payment_attempt_spread_fixed();
