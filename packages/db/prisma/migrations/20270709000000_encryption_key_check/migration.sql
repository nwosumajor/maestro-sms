-- WHICH KEY THIS DATABASE WAS ENCRYPTED WITH.
--
-- Field-encrypted columns (medical records, salaries, payslips, bank details)
-- are readable only with DATA_ENCRYPTION_KEY, and nothing recorded which key
-- that was. Start the application with a DIFFERENT one — a regenerated secret,
-- a settings file replaced by its template — and it ran: every read came back
-- empty, every new write went in under the new key, and the two could never be
-- reconciled. Database backups do not help; they hold the same ciphertext.
--
-- One row. `fingerprint` is HMAC-SHA256 over a fixed label, keyed with the
-- master key: it identifies the key and reveals nothing usable about it. The
-- worker stamps it once, and only after proving the key reads what is already
-- stored; every later start compares, and refuses on a mismatch.
--
-- GLOBAL (no schoolId): the key is one per deployment, not per school. Row
-- security is ENABLED in rls/132 — app role SELECT-only, written by the
-- privileged client — so this is not an addition to the short list of tables
-- with no row security at all.
CREATE TABLE "encryption_key_check" (
    "id" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "encryption_key_check_pkey" PRIMARY KEY ("id")
);
