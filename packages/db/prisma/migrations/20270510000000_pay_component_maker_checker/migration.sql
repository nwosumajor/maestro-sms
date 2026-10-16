-- Pay components are maker-checker (security finding F11). One hr.write holder
-- could add an unlimited recurring ALLOWANCE — their own included — that every
-- MONTHLY payroll then paid, with no second person and no step-up, while a base
-- salary change needed two. Adds and removals are now requests a different
-- hr.salary.approve holder decides; payroll still reads `active`.
--
-- Existing rows are what payroll already pays, so they are ACTIVE; an inactive
-- one (none are expected — removal used to delete) reads as REMOVED.
ALTER TABLE "pay_component"
  ADD COLUMN "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN "decidedById" UUID,
  ADD COLUMN "decidedAt" TIMESTAMP(3),
  ADD COLUMN "removalRequestedById" UUID;

UPDATE "pay_component" SET "status" = 'REMOVED' WHERE "active" = false;
