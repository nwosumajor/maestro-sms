-- The principal's name and REAL email on a public onboarding request, when the
-- requester is somebody else. Their sign-in ID is generated at provisioning and
-- is not a mailbox; this address pre-fills where their set-password link and
-- password resets go. Nullable: every existing request is unchanged, and the
-- table's grants are table-level (rls/30), so no policy change is needed.
ALTER TABLE "onboarding_request" ADD COLUMN "principalName" TEXT;
ALTER TABLE "onboarding_request" ADD COLUMN "principalEmail" TEXT;
