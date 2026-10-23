// =============================================================================
// An index the TENANT cannot use
// =============================================================================
// Under row-level security Postgres will not evaluate a NON-LEAKPROOF function
// ahead of the policy — it might leak another tenant's row through an error or
// a side channel — so a query condition built on one (lower, btrim, ILIKE,
// to_tsvector, @@ …) is never an index condition for the app role. An index on
// such an EXPRESSION is therefore invisible to the role every request runs as,
// while EXPLAIN as the superuser (who bypasses RLS) shows it being used.
//
// Found in finance 6c: the duplicate-reference check compared
// `lower(btrim(reference))` with an index on exactly that, and at ten years the
// app role scanned every payment the school ever took — 197 ms per payment
// recorded, 548 ms per approver-queue page — against 0.11 ms for the superuser.
// The fix stores the normalised key in a column (texteq IS leakproof).
//
// This walks the catalogue: every expression index on a table with row
// security must be UNIQUE (it enforces on write, whoever reads), or built only
// from leakproof functions, or be named below with what is true about it.
//
// Needs TEST_ADMIN_URL. Skips otherwise.
// =============================================================================
import { Pool } from "pg";

const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = ADMIN_URL ? describe : describe.skip;

/**
 * KNOWN, NOT FIXED — each a real finding, not a false positive. Full-text
 * matching (`@@`, `to_tsvector`) is not leakproof, so under RLS these GIN
 * indexes are never used by the app role and a search reads every row its
 * leakproof filters leave and computes the tsvector on the fly. Measure at
 * volume before changing them.
 */
const KNOWN: Record<string, string> = {
  message_body_fts:
    "Message search. Bounded by the caller's OWN thread memberships (leakproof equality joins), so it reads that person's messages, not the school's — but not by this index.",
  discussion_post_body_fts:
    "Discussion search. Bounded by the groups the caller can see — for a moderator, the whole forum — so it grows with the forum's lifetime. Not served by this index.",
};

d("an index the tenant cannot use", () => {
  let admin: Pool;
  beforeAll(() => {
    admin = new Pool({ connectionString: ADMIN_URL });
  });
  afterAll(async () => {
    await admin.end();
  });

  it("every expression index on a row-security table is unique, leakproof, or named with its reason", async () => {
    const { rows } = await admin.query<{ idx: string; tbl: string; is_unique: boolean; leaky: string[] }>(`
      SELECT i.relname AS idx, c.relname AS tbl, x.indisunique AS is_unique,
             ARRAY(
               SELECT DISTINCT p.proname
                 FROM pg_depend dep
                 JOIN pg_proc p ON p.oid = dep.refobjid
                WHERE dep.classid = 'pg_class'::regclass AND dep.objid = x.indexrelid
                  AND dep.refclassid = 'pg_proc'::regclass AND NOT p.proleakproof
             ) AS leaky
        FROM pg_index x
        JOIN pg_class i ON i.oid = x.indexrelid
        JOIN pg_class c ON c.oid = x.indrelid
       WHERE x.indexprs IS NOT NULL AND c.relrowsecurity AND c.relnamespace = 'public'::regnamespace`);
    // A walk that finds nothing must not pass: the known ones are expression indexes.
    expect(rows.map((r) => r.idx)).toEqual(expect.arrayContaining(Object.keys(KNOWN)));
    const offenders = rows
      .filter((r) => !r.is_unique && r.leaky.length > 0 && !(r.idx in KNOWN))
      .map((r) => `${r.tbl}.${r.idx} — built on non-leakproof ${r.leaky.join(", ")}: the app role can never use it under RLS. Store the value in a column and compare with "=".`);
    expect(offenders).toEqual([]);
  });

  it("names nothing that has stopped existing", async () => {
    const { rows } = await admin.query<{ relname: string }>(`SELECT relname FROM pg_class WHERE relname = ANY($1)`, [Object.keys(KNOWN)]);
    expect(rows.map((r) => r.relname).sort()).toEqual(Object.keys(KNOWN).sort());
  });
});
