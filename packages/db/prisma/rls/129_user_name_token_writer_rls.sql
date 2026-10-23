-- =============================================================================
-- 129: user_name_token — let its ONE writer write
-- =============================================================================
-- 128 FORCEs row security and gives the table a SELECT policy only, because the
-- app role must never write a token. Its one writer is the SECURITY DEFINER
-- trigger `user_name_tokens()` (migration 20270624000000), which runs as the
-- function's OWNER — the role that ran the migrations. Locally that is a
-- superuser, which ignores row security, so every test passed. On RDS the
-- migration role is the master user: NOT a superuser and without BYPASSRLS, so
-- with no INSERT policy the trigger's insert is refused and EVERY new user —
-- onboarding, imports, an admin adding a teacher — fails with "new row violates
-- row-level security policy for table user_name_token". With no DELETE policy a
-- RENAME fails the same way after silently deleting nothing.
--
-- These policies are granted to the function's owner ONLY, read from pg_proc
-- rather than named, because that role differs by deployment. The app role
-- still holds no write GRANT (128 revokes it), so this opens nothing to it.
-- Kept as its own file so a database that already applied 128 gets it.
-- Sentinel: user_name_token_writer_delete.
-- =============================================================================

DO $$
DECLARE
  writer text;
BEGIN
  SELECT r.rolname INTO writer
    FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
   WHERE p.proname = 'user_name_tokens' AND p.pronamespace = 'public'::regnamespace;
  IF writer IS NULL THEN
    RAISE EXCEPTION 'user_name_tokens() is missing — run the migrations before the RLS files';
  END IF;
  EXECUTE format('CREATE POLICY user_name_token_writer_insert ON "user_name_token" FOR INSERT TO %I WITH CHECK (true)', writer);
  EXECUTE format('CREATE POLICY user_name_token_writer_delete ON "user_name_token" FOR DELETE TO %I USING (true)', writer);
END $$;
