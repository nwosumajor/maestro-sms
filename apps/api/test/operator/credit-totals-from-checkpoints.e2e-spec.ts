// =============================================================================
// The operator's credit totals, read without the ledger — and still exact
// =============================================================================
// The message-credit ledger is one row per message sent. The operator's page
// summed every row of every school it listed (112-165 ms PER SCHOOL at five
// years of 500 messages a day), and its comp re-summed the school's whole
// ledger. Both now use the school-side rule — newest CHECKPOINT plus what
// followed — and derive SENT from the balance rather than counting it.
//
// A derivation is only as good as the identity behind it, so this proves it on
// real Postgres against the brute-force answer: purchases, sends, a comp, a
// refund, a checkpoint taken mid-way exactly as the sweep writes one, activity
// after it, and a second school with no checkpoint at all.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "credit-totals-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { PrismaClient, prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { OperatorCreditsService } from "../../src/operator/operator-credits.service";
import { creditBalanceInTx, creditTotalsFor } from "../../src/notifications/credit-balance";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("operator credit totals are exact without reading the SEND rows (real Postgres)", () => {
  let admin: Pool;
  let privileged: PrismaClient;
  const OLD = randomUUID(); // has a checkpoint
  const YOUNG = randomUUID(); // has none yet
  const OP = randomUUID();

  const entry = (school: string, delta: number, reason: string, at: string, balanceAfter: number | null = null) =>
    admin.query(
      `INSERT INTO message_credit_entry (id,"schoolId","deltaCredits",reason,"balanceAfter","createdAt") VALUES (gen_random_uuid(),$1,$2,$3,$4,$5::timestamp)`,
      [school, delta, reason, balanceAfter, at],
    );
  /** The brute-force answer the page used to compute. */
  const truth = async (school: string) => {
    const r = (
      await admin.query(
        `SELECT COALESCE(sum("deltaCredits"),0)::int AS balance,
                COALESCE(sum("deltaCredits") FILTER (WHERE reason = 'PURCHASE'),0)::int AS purchased,
                COALESCE(-sum("deltaCredits") FILTER (WHERE reason = 'SEND'),0)::int AS sent,
                COALESCE(sum("deltaCredits") FILTER (WHERE reason = 'ADJUST'),0)::int AS adjusted
           FROM message_credit_entry WHERE "schoolId" = $1`,
        [school],
      )
    ).rows[0];
    return r as { balance: number; purchased: number; sent: number; adjusted: number };
  };

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    privileged = new PrismaClient({ datasources: { db: { url: ADMIN_URL! } } });
    for (const [id, name] of [[OLD, "Credits Old"], [YOUNG, "Credits Young"]]) {
      await admin.query(`INSERT INTO school (id,name,slug,status,"updatedAt") VALUES ($1,$2,$3,'ACTIVE',now())`, [id, name, `cr-${id.slice(0, 8)}`]);
    }
    await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,'Op','x',now())`, [OP, OLD, `${OP}@cr.test`]);

    // OLD: bought 1,000, sent 300, comped 50, refunded 100 back to the payer...
    await entry(OLD, 1000, "PURCHASE", "2026-01-01 09:00");
    for (let i = 0; i < 300; i++) await entry(OLD, -1, "SEND", `2026-02-01 09:${String(i % 60).padStart(2, "0")}:${String(Math.floor(i / 60)).padStart(2, "0")}`);
    await entry(OLD, 50, "ADJUST", "2026-03-01 09:00");
    await entry(OLD, -100, "REFUND", "2026-03-15 09:00");
    // ...then the sweep's checkpoint, computed from the FULL ledger as the sweep does...
    const atCheckpoint = (await admin.query(`SELECT sum("deltaCredits")::int AS b FROM message_credit_entry WHERE "schoolId" = $1`, [OLD])).rows[0].b;
    await entry(OLD, 0, "CHECKPOINT", "2026-04-01 00:00", atCheckpoint);
    // ...and life after it: another purchase, more sends, a debit comp.
    await entry(OLD, 500, "PURCHASE", "2026-05-01 09:00");
    for (let i = 0; i < 40; i++) await entry(OLD, -1, "SEND", `2026-06-01 10:${String(i).padStart(2, "0")}`);
    await entry(OLD, -20, "ADJUST", "2026-07-01 09:00");

    // YOUNG: no checkpoint yet — summed in full.
    await entry(YOUNG, 200, "PURCHASE", "2026-09-01 09:00");
    for (let i = 0; i < 7; i++) await entry(YOUNG, -1, "SEND", `2026-09-02 09:0${i}`);
  });

  afterAll(async () => {
    await admin.query(`DELETE FROM audit_log WHERE "schoolId" = ANY($1::uuid[])`, [[OLD, YOUNG]]);
    await admin.query(`DELETE FROM message_credit_entry WHERE "schoolId" = ANY($1::uuid[])`, [[OLD, YOUNG]]);
    await admin.query(`DELETE FROM "user" WHERE id = $1`, [OP]);
    await admin.query(`DELETE FROM school WHERE id = ANY($1::uuid[])`, [[OLD, YOUNG]]);
    await admin.end();
    await privileged.$disconnect();
    await prisma.$disconnect();
  });

  it("matches the brute-force sums for a school with a checkpoint and one without", async () => {
    const got = await creditTotalsFor(privileged, [OLD, YOUNG]);
    expect(got.get(OLD)).toEqual(await truth(OLD));
    expect(got.get(YOUNG)).toEqual(await truth(YOUNG));
    // The figures themselves, so a shared mistake in `truth` cannot hide one.
    expect(got.get(OLD)).toEqual({ balance: 1090, purchased: 1500, sent: 340, adjusted: 30 });
    expect(got.get(YOUNG)).toEqual({ balance: 193, purchased: 200, sent: 7, adjusted: 0 });
  });

  it("the school's own balance and the page agree", async () => {
    const tenant = new PrismaTenantService();
    const own = await tenant.runAsTenantReadOnly({ schoolId: OLD, userId: OP }, (tx) => creditBalanceInTx(tx, OLD));
    expect(own).toBe((await creditTotalsFor(privileged, [OLD])).get(OLD)!.balance);
  });

  it("the operator's page and comp report the true balance", async () => {
    const svc = new OperatorCreditsService(new PrismaTenantService() as never, new AuditLogService() as never, { client: privileged } as never);
    const operator = { schoolId: OLD, userId: OP, roles: ["super_admin"], permissions: ["platform.operate"] } as never;
    const page = await svc.listBalances(operator, { q: "Credits " });
    const row = page.rows.find((r) => r.schoolId === OLD)!;
    expect({ balance: row.balance, purchased: row.totalPurchased, sent: row.totalSent, adjusted: row.totalAdjusted }).toEqual(await truth(OLD));
    const comp = await svc.adjust(operator, OLD, 25, "goodwill");
    expect(comp.newBalance).toBe((await truth(OLD)).balance);
  });
});
