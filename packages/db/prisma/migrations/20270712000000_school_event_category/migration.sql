-- A calendar event's KIND, so the month view can colour it.
-- Existing events are GENERAL, which is what they already were. Constant
-- default => no table rewrite on Postgres 11+, safe on a live table.
ALTER TABLE "school_event" ADD COLUMN "category" TEXT NOT NULL DEFAULT 'GENERAL';

-- The allowed set is enforced in the database too: a typo stored here would be
-- an event no colour, legend or filter recognises.
ALTER TABLE "school_event"
  ADD CONSTRAINT "school_event_category_check"
  CHECK ("category" IN ('GENERAL', 'MEETING', 'EXAM', 'TEST'));
