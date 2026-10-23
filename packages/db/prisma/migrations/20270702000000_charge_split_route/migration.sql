-- WHERE A CHARGE'S MONEY WENT is a fact about the CHARGE, not about the school.
--
-- "Held by the platform for the school" was decided at posting time from the
-- school's CURRENT subaccount. Two routes never split at all: a dedicated
-- (virtual) bank account was created with no subaccount, so every transfer to
-- it landed in the PLATFORM's account; and a school with a subaccount had those
-- transfers marked NOT held — the platform kept the cash and nothing said it
-- was owed. The route is now recorded where the charge is opened:
--   payment_attempt.splitTo   — the subaccount the checkout was opened with, or 'PLATFORM'
--   student_virtual_account.splitTo — what the account was created to split to
-- NULL = not recorded (a row from before this), and only then is the school's
-- current state consulted, as before.
ALTER TABLE "payment_attempt" ADD COLUMN "splitTo" TEXT;
ALTER TABLE "student_virtual_account" ADD COLUMN "splitTo" TEXT;
-- Every dedicated account made so far was created WITHOUT a subaccount: its
-- transfers settle to the platform. Recorded as exactly that.
UPDATE "student_virtual_account" SET "splitTo" = 'PLATFORM' WHERE "splitTo" IS NULL;
