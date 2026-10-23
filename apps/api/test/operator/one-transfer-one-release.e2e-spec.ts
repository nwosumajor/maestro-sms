// =============================================================================
// One bank transfer, one release — even when two people press at once
// =============================================================================
// `release` read the school's unreleased held payments, created a release for
// their total, then stamped them. At READ COMMITTED nothing held the rows
// between the read and the stamp, so two presses (two operators, or one
// double-click) could each read the same payments: the second waited only on
// the FIRST's row update, then overwrote `platformReleaseId` with its own. Two
// release records for one transfer, the money counted as paid out twice in
// `releasedTotals`, and the first record left covering payments that no longer
// point at it.
//
// The docstring promised "a duplicate press cannot create a second record" —
// true only for presses that do not overlap.
//
// Proven by INTERLEAVING, not by firing requests and hoping: a second
// connection locks and releases the payments first; the service must WAIT for
// it, then find nothing left and refuse with the SAME words a later press gets.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "settlement-release-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { SettlementReleaseService } from "../../src/operator/settlement-release.service";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("a settlement release is serialised on the payments it discharges (real Postgres)", () => {
  let admin: Pool;
  let service: SettlementReleaseService;
  const S = randomUUID();
  const OP = randomUUID();
  const PUPIL = randomUUID();
  const INV_NGN = randomUUID();
  const INV_USD = randomUUID();
  const operator = { schoolId: S, userId: OP, roles: ["super_admin"], permissions: ["platform.settlement.release"] };

  const releases = async () =>
    (await admin.query(`SELECT id, currency, "amountMinor", "paymentCount" FROM platform_settlement_release WHERE "schoolId" = $1 ORDER BY "createdAt"`, [S])).rows;
  const stamps = async () =>
    (await admin.query(`SELECT "platformReleaseId" AS r, count(*)::int AS n FROM payment WHERE "schoolId" = $1 GROUP BY 1`, [S])).rows;

  /** A POSTED card payment the platform holds — allocated, as the ledger's deferred trigger requires. */
  const held = (inv: string, amt: number) =>
    admin.query(
      `WITH p AS (INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,"recordedById","settledToPlatform")
                  VALUES (gen_random_uuid(),$1,$2,$3,'CARD',$4,true) RETURNING id)
       INSERT INTO payment_allocation (id,"schoolId","paymentId","invoiceId","amountMinor","allocatedById")
       SELECT gen_random_uuid(),$1,id,$2,$3,$4 FROM p`,
      [S, inv, amt, OP],
    );

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    await admin.query(`INSERT INTO school (id,name,slug,status,currency,"updatedAt") VALUES ($1,'SR',$2,'ACTIVE','NGN',now())`, [S, "sr-" + S.slice(0, 8)]);
    for (const u of [OP, PUPIL]) await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,'SR','x',now())`, [u, S, `${u}@sr.test`]);
    for (const [inv, cur] of [[INV_NGN, "NGN"], [INV_USD, "USD"]]) {
      await admin.query(
        `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","updatedAt") VALUES ($1,$2,$3,$4,'PAID',$5,100000,now(),$6,now())`,
        [inv, S, PUPIL, `SR-${cur}`, cur, OP],
      );
    }
    // Three NGN card payments the platform is holding, and one USD.
    for (const [inv, amt] of [[INV_NGN, 30000], [INV_NGN, 20000], [INV_NGN, 10000], [INV_USD, 5000]] as const) {
      await held(inv, amt);
    }
    service = new SettlementReleaseService(
      new PrismaTenantService() as never,
      new AuditLogService() as never,
      { client: { school: { findFirst: async () => ({ id: S }) } } } as never,
    );
  });

  afterAll(async () => {
    await admin.query(`DELETE FROM audit_log WHERE "schoolId" = $1`, [S]);
    await admin.query(`UPDATE payment SET "platformReleaseId" = NULL WHERE "schoolId" = $1`, [S]);
    for (const t of ["payment_allocation", "platform_settlement_release", "payment", "invoice"]) await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM school WHERE id = $1`, [S]);
    await admin.end();
    await prisma.$disconnect();
  });

  it("waits for a concurrent release, then refuses — one record for one transfer", async () => {
    const other = await admin.connect();
    let first: string;
    try {
      await other.query("BEGIN");
      // The other press: lock what it is about to discharge, record, stamp.
      const held = (
        await other.query(
          `SELECT p.id FROM payment p JOIN invoice i ON i.id = p."invoiceId"
            WHERE p."schoolId" = $1 AND p."settledToPlatform" AND p."platformReleaseId" IS NULL AND i.currency = 'NGN'
            FOR UPDATE OF p`,
          [S],
        )
      ).rows.map((r: { id: string }) => r.id);
      expect(held).toHaveLength(3);
      first = (
        await other.query(
          `INSERT INTO platform_settlement_release (id,"schoolId","amountMinor",currency,"paymentCount",reference,"releasedById","updatedAt")
           VALUES (gen_random_uuid(),$1,60000,'NGN',3,'FT-FIRST',$2,now()) RETURNING id`,
          [S, OP],
        )
      ).rows[0].id;
      await other.query(`UPDATE payment SET "platformReleaseId" = $1 WHERE id = ANY($2::uuid[])`, [first, held]);

      // The second press starts while the first holds the payments.
      let settled = false;
      const outcome = service.release(operator as never, S, { reference: "FT-SECOND", currency: "NGN" }).then(
        (r) => { settled = true; return r; },
        (e) => { settled = true; return e as Error; },
      );
      await new Promise((r) => setTimeout(r, 800));
      expect(settled).toBe(false); // WAITING on the payments, not racing past them
      // And waiting at the READ — before it has recorded anything. Without the
      // row lock it would also wait, but later, on the stamp, with its own
      // release already written; the claim below would then have to undo it.
      const waiting = (
        await admin.query(
          `SELECT query FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database() AND pid <> pg_backend_pid()`,
        )
      ).rows.map((r: { query: string }) => r.query);
      expect(waiting.some((q: string) => /FOR UPDATE OF p/.test(q))).toBe(true);
      await other.query("COMMIT");

      const r = await outcome;
      expect(r).toBeInstanceOf(Error);
      // The SAME refusal a press after the fact gets — the race and the guard
      // must answer alike.
      expect((r as Error).message).toBe("Nothing is held for this school in NGN.");
    } finally {
      // A failure before COMMIT must not return a connection still holding the
      // payments' locks — every later case would wait on it.
      await other.query("ROLLBACK").catch(() => undefined);
      other.release();
    }
    expect((await releases()).filter((x) => x.currency === "NGN")).toEqual([
      { id: first!, currency: "NGN", amountMinor: 60000, paymentCount: 3 },
    ]);
    // Every NGN payment still points at the FIRST release; the USD one is untouched.
    expect(await stamps()).toEqual(
      expect.arrayContaining([{ r: first!, n: 3 }, { r: null, n: 1 }]),
    );
  });

  it("a later press of the same currency gets that same refusal", async () => {
    await expect(service.release(operator as never, S, { reference: "FT-THIRD", currency: "NGN" })).rejects.toThrow(
      "Nothing is held for this school in NGN.",
    );
  });

  it("a press for ANOTHER currency is not refused by the first — it releases its own", async () => {
    const out = await service.release(operator as never, S, { reference: "FT-USD", currency: "USD" });
    expect(out.held).toEqual([]);
    expect((await releases()).map((x) => [x.currency, x.amountMinor, x.paymentCount])).toEqual([
      ["NGN", 60000, 3],
      ["USD", 5000, 1],
    ]);
  });

  it("two presses fired together leave exactly one release", async () => {
    // Fresh held money for this case, then two real service calls at once.
    for (const amt of [7000, 8000]) {
      await held(INV_NGN, amt);
    }
    const results = await Promise.allSettled([
      service.release(operator as never, S, { reference: "FT-A", currency: "NGN" }),
      service.release(operator as never, S, { reference: "FT-B", currency: "NGN" }),
    ]);
    expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const ngn = (await releases()).filter((x) => x.currency === "NGN");
    expect(ngn).toHaveLength(2); // the interleaving case's, and this one
    expect(ngn[1]).toMatchObject({ amountMinor: 15000, paymentCount: 2 });
  });
});
