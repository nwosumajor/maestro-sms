-- Temporary, escalating lockout (security finding F6) needs to know when the
-- last failed credential check happened, so a quiet 24 hours resets the count.
-- Nullable: no existing row has a recorded failure time, which reads as "no
-- recent failure" — an account already locked keeps its lock (lockedUntil is
-- untouched) and is timed out by the new policy from its recorded lock start.
ALTER TABLE "user" ADD COLUMN "lastFailedLoginAt" TIMESTAMP(3);
