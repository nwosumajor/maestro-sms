-- Searching a bill by its number, the pupil's admission number or a word of
-- the pupil's name — with an INDEX, under row-level security.
--
-- Measured at ten years (405,000 bills, 43,506 people, one school), as the app
-- role: `reference ILIKE '%q%'` scanned every bill (499 ms) and
-- `name ILIKE '%q%'` every person (114 ms) on each keystroke's search, both
-- growing with the school's age.
--
-- // GOTCHA: an index cannot serve ILIKE here at all. Under RLS a predicate
-- // Postgres cannot prove LEAKPROOF is applied after the policy, and the LIKE
-- // operators are not leakproof (`texticlike`, `textlike`: false), so a
-- // trigram index would sit unused for the same reason. The PATTERN
-- // comparison operators are (`text_pattern_ge` / `text_pattern_lt`: true), so
-- // a PREFIX is an index range in byte order: `col ~>=~ q AND col ~<~ next(q)`.

-- Bill numbers and admission numbers: a prefix on a byte-order index.
CREATE INDEX IF NOT EXISTS "invoice_reference_prefix_idx" ON "invoice" ("schoolId", "reference" text_pattern_ops);
CREATE INDEX IF NOT EXISTS "student_profile_admission_prefix_idx" ON "student_profile" ("schoolId", "admissionNumber" text_pattern_ops) WHERE "admissionNumber" IS NOT NULL;

-- A person's name, word by word, lower-cased: "Jide Okeke" is found by "oke"
-- (surname) as well as "jid" (first name). Kept by a TRIGGER on "user", so
-- every writer of a name — the app, the importer, the seed, the operator —
-- keeps it true, and none of them has to remember to.
CREATE TABLE "user_name_token" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "schoolId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "token" TEXT NOT NULL,
    CONSTRAINT "user_name_token_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "user_name_token_user_token_key" ON "user_name_token" ("userId", "token");
CREATE INDEX "user_name_token_prefix_idx" ON "user_name_token" ("schoolId", "token" text_pattern_ops);
ALTER TABLE "user_name_token" ADD CONSTRAINT "user_name_token_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- A purged person takes their name tokens with them.
ALTER TABLE "user_name_token" ADD CONSTRAINT "user_name_token_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- SECURITY DEFINER, so the app role needs NO write grant on the table (rls/128
-- gives it SELECT only): the tokens can only ever say what a name says.
CREATE OR REPLACE FUNCTION user_name_tokens() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  DELETE FROM user_name_token WHERE "userId" = NEW.id;
  INSERT INTO user_name_token ("schoolId", "userId", "token")
  SELECT DISTINCT NEW."schoolId", NEW.id, t
    FROM regexp_split_to_table(lower(COALESCE(NEW.name, '')), '[^[:alnum:]]+') AS t
   WHERE t <> '';
  RETURN NEW;
END;
$$;
CREATE TRIGGER user_name_tokens
  AFTER INSERT OR UPDATE OF name, "schoolId" ON "user"
  FOR EACH ROW EXECUTE FUNCTION user_name_tokens();

-- Everyone already here.
INSERT INTO user_name_token ("schoolId", "userId", "token")
SELECT DISTINCT u."schoolId", u.id, t
  FROM "user" u, regexp_split_to_table(lower(COALESCE(u.name, '')), '[^[:alnum:]]+') AS t
 WHERE t <> ''
ON CONFLICT ("userId", "token") DO NOTHING;
