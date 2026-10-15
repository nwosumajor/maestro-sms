-- Founding-admin logins the PLATFORM minted are not mailboxes.
--
-- Operator provisioning prefills `admin@<slug>.school` / `principal@<slug>.school`
-- as sign-in identifiers. `.school` is a public TLD the platform does not own,
-- and these accounts were created WITHOUT `loginEmailGenerated` — so mail for them
-- went to whoever owns that domain. Worse, `20260930000000_user_contact_email`
-- copied `email` into `contactEmail`, so `deliverableEmail()` (which prefers the
-- contact address) also returned the minted string. Security finding F1.
--
-- Exact match only, scoped to the account's OWN school's slug — never a domain
-- rule, because a school may genuinely own the domain its slug spells and other
-- addresses on it are real mailboxes.
--
--   1. flag the identifier as generated (what deliverableEmail keys on);
--   2. clear a contactEmail that is merely a copy of that identifier.
-- A contactEmail that differs (a real address someone recorded) is kept.
-- Idempotent: a re-run matches nothing new.
UPDATE "user" u
SET "loginEmailGenerated" = true,
    "contactEmail" = CASE
      WHEN lower(u."contactEmail") IN (
        'admin@' || lower(s.slug) || '.school',
        'principal@' || lower(s.slug) || '.school'
      ) THEN NULL
      ELSE u."contactEmail"
    END
FROM "school" s
WHERE u."schoolId" = s.id
  AND lower(u.email) IN (
    'admin@' || lower(s.slug) || '.school',
    'principal@' || lower(s.slug) || '.school'
  );
