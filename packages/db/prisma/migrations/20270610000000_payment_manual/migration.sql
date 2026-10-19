-- Finance stage 6c: a payment KEYED AT THE DESK, as opposed to settled by a
-- rail. False for every existing row — which door a payment came through was
-- never recorded, so history is not guessed at; the end-of-day report says it
-- counts desk payments from here on.
ALTER TABLE "payment" ADD COLUMN "manual" BOOLEAN NOT NULL DEFAULT false;

-- The end-of-day report: one recorder's desk payments over one school day.
-- Partial, because the rails write far more payments than a desk does.
CREATE INDEX "payment_desk_day_idx" ON "payment" ("schoolId", "recordedById", "createdAt") WHERE "manual";
