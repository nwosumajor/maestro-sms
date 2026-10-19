-- Finance stage 6b: a receipt can be VOIDED — once, and in no other way.
-- The app role gets UPDATE on the four void columns only (rls/121); this
-- trigger holds the same line for every role, the table owner included, so
-- a receipt's number, payment, code and issue are never rewritten and a void
-- is never undone. A replacement is a NEW row (its own number and code); the
-- voided one stays, so the number a family holds keeps answering, as VOID.
CREATE OR REPLACE FUNCTION receipt_guard_update() RETURNS trigger AS $$
BEGIN
  IF OLD."status" <> 'ISSUED' THEN
    RAISE EXCEPTION 'receipt % is already % — a void is final', OLD."number", OLD."status" USING ERRCODE = '23514';
  END IF;
  IF NEW."status" <> 'VOID' THEN
    RAISE EXCEPTION 'a receipt changes only by being voided' USING ERRCODE = '23514';
  END IF;
  IF NEW."number" IS DISTINCT FROM OLD."number"
     OR NEW."paymentId" IS DISTINCT FROM OLD."paymentId"
     OR NEW."schoolId" IS DISTINCT FROM OLD."schoolId"
     OR NEW."verificationCode" IS DISTINCT FROM OLD."verificationCode"
     OR NEW."issuedAt" IS DISTINCT FROM OLD."issuedAt"
     OR NEW."issuedById" IS DISTINCT FROM OLD."issuedById" THEN
    RAISE EXCEPTION 'a receipt''s number, payment, code and issue never change' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER receipt_guard_update
  BEFORE UPDATE ON "receipt"
  FOR EACH ROW EXECUTE FUNCTION receipt_guard_update();
