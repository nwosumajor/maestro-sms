-- Finding a bill by the END of its number — "000123" or "FO-LATE" — with an
-- index, under row-level security.
--
-- Staff look a bill up from a parent's copy, and type its tail as often as its
-- head: the last digits of INV-2026-000123. The prefix range on
-- `invoice_reference_prefix_idx` (migration 20270624000000) cannot answer that,
-- and an anywhere-match ILIKE scans every bill (264 ms at ten years) because
-- under RLS no index can serve a non-leakproof operator.
--
-- // GOTCHA: `reverse(reference) ~>=~ q` would not use an index either — the
-- // FUNCTION is not leakproof (`reverse`: false), so the qual is applied after
-- // the policy. The reversed text has to be a plain COLUMN for the leakproof
-- // pattern operators to reach an index. Kept by a BEFORE trigger on EVERY
-- // insert and update, so nothing — app, import, operator — can leave it
-- // disagreeing with the reference, even by writing it directly.

ALTER TABLE "invoice" ADD COLUMN "referenceReversed" TEXT;

UPDATE "invoice" SET "referenceReversed" = reverse(upper("reference")) WHERE "reference" IS NOT NULL;

CREATE OR REPLACE FUNCTION invoice_reference_reversed() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW."referenceReversed" := reverse(upper(NEW."reference"));
  RETURN NEW;
END;
$$;
CREATE TRIGGER invoice_reference_reversed
  BEFORE INSERT OR UPDATE ON "invoice"
  FOR EACH ROW EXECUTE FUNCTION invoice_reference_reversed();

CREATE INDEX IF NOT EXISTS "invoice_reference_suffix_idx" ON "invoice" ("schoolId", "referenceReversed" text_pattern_ops);
