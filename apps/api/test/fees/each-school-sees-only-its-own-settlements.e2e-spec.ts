// =============================================================================
// Each school sees only its own settlements (finance stage 7c, part 2)
// =============================================================================
// The daily pull reads Paystack ONCE for the platform and writes per school,
// deciding whose a charge is FROM OUR RECORDS — never from the provider's
// listing. Real Postgres, two schools, a Paystack double that answers as its
// contract says (settlements per subaccount, statuses, charges with references):
//   1. switched off, it does nothing and says why;
//   2. a settlement paid to school A, of A's charges, is recorded for A — and
//      school B sees nothing of it;
//   3. ONE charge of B's inside A's settlement — or a charge split to B's
//      subaccount — HOLDS the whole settlement: neither school gets a row, the
//      owners are told, and no school can read the hold;
//   4. an unknown subaccount and mixed currencies are held; the platform's own
//      account is nobody's; a pending settlement waits; one whose charges
//      could not all be read is retried, not held;
//   5. a second run records nothing twice; a resolved hold is tried again;
//   6. the provider's total is compared with the lines, never chosen between;
//   7. card payments not seen in any settlement are listed — only once the
//      school's settlements are being pulled, and only past the grace days.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "settlement-sync-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma, PrismaClient } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { SettlementImportService } from "../../src/fees/settlement-import.service";
import { SettlementSyncService } from "../../src/fees/settlement-sync.service";
import type { PaystackSettlement, PaystackSettlementLine } from "../../src/payments/paystack.service";
import { ensureSystemActor, SYSTEM_ACTOR_ID } from "../support/system-actor";

jest.setTimeout(180_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;
const SYSTEM = SYSTEM_ACTOR_ID;

d("each school sees only its own settlements (real Postgres)", () => {
  let admin: Pool;
  let app: Pool;
  let privileged: PrismaClient;
  let sync: SettlementSyncService;
  let reads: SettlementImportService;
  const A = randomUUID();
  const B = randomUUID();
  const STAFF_A = randomUUID();
  const STAFF_B = randomUUID();
  const OWNER = randomUUID();
  const PUPIL_A = randomUUID();
  const PUPIL_B = randomUUID();
  const tag = A.slice(0, 6);
  const SUB_A = `ACCT_A_${tag}`;
  const SUB_B = `ACCT_B_${tag}`;
  const finance = (school: string, user: string) => ({ schoolId: school, userId: user, roles: ["bursar"], permissions: ["fee.read", "fee.reconcile.read"] });
  const notifications = { enqueue: jest.fn(async () => ({})), enqueueMany: jest.fn(async () => ({ created: 0, failed: 0 })) };

  // --- the provider, as its contract says ------------------------------------
  const settlements: PaystackSettlement[] = [];
  const charges = new Map<string, { lines: PaystackSettlementLine[]; complete: boolean }>();
  const paystack = {
    isConfigured: () => true,
    listSettlements: jest.fn(async () => ({ settlements: [...settlements], complete: true })),
    listSettlementTransactions: jest.fn(async (id: string) => charges.get(id) ?? { lines: [], complete: true }),
  };
  const settle = (id: string, sub: string | null, lines: PaystackSettlementLine[], over: Partial<PaystackSettlement> = {}, complete = true) => {
    settlements.push({ id, status: "success", currency: "NGN", settledOn: "2026-10-16", totalMinor: null, subaccountCode: sub, ...over });
    charges.set(id, { lines, complete });
  };
  const line = (reference: string, amountMinor: number, over: Partial<PaystackSettlementLine> = {}): PaystackSettlementLine => ({
    reference, amountMinor, feeMinor: Math.round(amountMinor * 0.015), currency: "NGN", subaccountCode: null, ...over,
  });

  /** A card payment taken online through Paystack, `days` ago — as the rails write it. */
  const gatewayPayment = async (school: string, pupil: string, creator: string, ref: string, amount: number, days: number, manual = false) => {
    const invoice = randomUUID();
    const payment = randomUUID();
    await admin.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","issuedAt","updatedAt")
       VALUES ($1,$2,$3,$4,'PAID','NGN',$5,'2026-12-01'::date,$6,now(),now())`,
      [invoice, school, pupil, `SY-${invoice.slice(0, 6)}`, amount, creator],
    );
    await admin.query(
      `WITH p AS (INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,reference,"recordedById",status,manual,"paidAt","createdAt")
         VALUES ($1,$2,$3,$4,'CARD',$5,$6,'POSTED',$7, now() - ($8 || ' days')::interval, now() - ($8 || ' days')::interval) RETURNING id)
       INSERT INTO payment_allocation (id,"schoolId","paymentId","invoiceId","amountMinor","allocatedById") SELECT gen_random_uuid(), $2, p.id, $3, $4, $6 FROM p`,
      [payment, school, invoice, amount, ref, creator, manual, String(days)],
    );
    await admin.query(
      `INSERT INTO payment_attempt (id,"schoolId","invoiceId","payerId",provider,reference,"idempotencyKey",currency,"invoiceAmountMinor","chargedMinor","platformFeeMinor",status,"paymentId","updatedAt")
       VALUES ($1,$2,$3,$4,'PAYSTACK',$5,$6,'NGN',$7,$7,0,'SUCCEEDED',$8,now())`,
      [randomUUID(), school, invoice, creator, ref, "ik-" + ref, amount, payment],
    );
    return payment;
  };
  const rowsIn = async (school: string) => Number(((await admin.query(`SELECT count(*) AS n FROM settlement WHERE "schoolId" = $1`, [school])).rows[0] as { n: string }).n);
  const holdOf = async (id: string) => (await admin.query(`SELECT reason, "paidToSchoolId" AS "schoolId", "resolvedAt", detail FROM settlement_hold WHERE "providerSettlementId" = $1 ORDER BY "createdAt"`, [id])).rows as Array<{ reason: string; schoolId: string | null; resolvedAt: Date | null; detail: Record<string, unknown> }>;

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    app = new Pool({ connectionString: APP_URL });
    privileged = new PrismaClient({ datasourceUrl: ADMIN_URL });
    // The SYSTEM actor every sweep records under — seeded in every real database.
    await ensureSystemActor(admin);
    for (const [id, sub] of [[A, SUB_A], [B, SUB_B]]) {
      await admin.query(`INSERT INTO school (id,name,slug,status,currency,"paystackSubaccountCode","updatedAt") VALUES ($1,$2,$3,'ACTIVE','NGN',$4,now())`, [id, `Sync ${id.slice(0, 4)}`, "sy-" + id.slice(0, 8), sub]);
    }
    for (const [u, sch, n] of [[STAFF_A, A, "Bursar A"], [STAFF_B, B, "Bursar B"], [PUPIL_A, A, "Ada A"], [PUPIL_B, B, "Bola B"], [OWNER, A, "Owner"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, sch, `${u}@sy.test`, n]);
    }
    const sa = ((await admin.query(`INSERT INTO role (id,name) VALUES (gen_random_uuid(),'super_admin') ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name RETURNING id`)).rows[0] as { id: string }).id;
    await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), A, OWNER, sa]);
    const tenant = new PrismaTenantService();
    const audit = new AuditLogService();
    sync = new SettlementSyncService(tenant as never, audit, { client: privileged } as never, paystack as never, notifications as never);
    // Reads only here; the provider's own pull closes cases with no confirmation.
    reads = new SettlementImportService(tenant as never, audit, { requestSettlementConfirmation: jest.fn(async () => ({ awaiting: 0, requestId: null, reason: null })) } as never);
  });

  afterAll(async () => {
    delete process.env.PAYSTACK_SETTLEMENT_SYNC;
    await admin.query(`DELETE FROM settlement_hold WHERE "providerSettlementId" LIKE $1`, [`%${tag}%`]);
    for (const sch of [A, B]) {
      for (const t of ["audit_log", "reconciliation_case", "settlement_transaction", "settlement", "payment_attempt", "payment_allocation", "receipt", "payment", "invoice", "document_sequence", "user_role", "school_settlement_account"]) {
        await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [sch]);
      }
    }
    await admin.query(`DELETE FROM audit_log WHERE "actorId" = $1 AND "schoolId" = ANY($2)`, [SYSTEM, [A, B]]);
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = ANY($1)`, [[A, B]]);
    await admin.query(`DELETE FROM school WHERE id = ANY($1)`, [[A, B]]);
    await app.end();
    await admin.end();
    await privileged.$disconnect();
    await prisma.$disconnect();
  });

  it("does nothing while switched off, and says why", async () => {
    delete process.env.PAYSTACK_SETTLEMENT_SYNC;
    const r = await sync.sync("MANUAL");
    expect(r.disabled).toMatch(/PAYSTACK_SETTLEMENT_SYNC is not 'on'/);
    expect(paystack.listSettlements).not.toHaveBeenCalled();
  });

  it("records a settlement of A's charges for A alone — B sees nothing — and compares the provider's total", async () => {
    process.env.PAYSTACK_SETTLEMENT_SYNC = "on";
    await gatewayPayment(A, PUPIL_A, STAFF_A, `PSK-A1-${tag}`, 1_500_000, 10);
    await gatewayPayment(A, PUPIL_A, STAFF_A, `PSK-A2-${tag}`, 900_000, 10);
    settle(`S-A-${tag}`, SUB_A, [line(`PSK-A1-${tag}`, 1_500_000), line(`PSK-A2-${tag}`, 850_000), line(`PSK-STRANGER-${tag}`, 10_000)], { totalMinor: 2_360_000 });
    const r = await sync.sync("MANUAL");
    expect(r).toMatchObject({ recorded: 1, held: 0, failed: 0 });
    const a = await reads.list(finance(A, STAFF_A) as never, {});
    const mine = a.items.find((s) => s.providerSettlementId === `S-A-${tag}`)!;
    expect(mine).toMatchObject({ source: "API", lineCount: 3, matchCounts: { MATCHED: 1, AMOUNT_MISMATCH: 1, UNMATCHED: 1 }, reportedTotalMinor: 2_360_000, totalsAgree: true });
    expect((await reads.list(finance(B, STAFF_B) as never, {})).total).toBe(0);
  });

  it("HOLDS the whole settlement when one charge in it is another school's — nobody gets a row, the owners are told", async () => {
    await gatewayPayment(B, PUPIL_B, STAFF_B, `PSK-B1-${tag}`, 400_000, 10);
    settle(`S-MIX-${tag}`, SUB_A, [line(`PSK-A1-${tag}-again`, 100_000), line(`PSK-B1-${tag}`, 400_000)]);
    notifications.enqueue.mockClear();
    const beforeA = await rowsIn(A);
    const r = await sync.sync("MANUAL");
    expect(r.held).toBe(1);
    expect(await rowsIn(A)).toBe(beforeA);
    expect(await rowsIn(B)).toBe(0);
    const [h] = await holdOf(`S-MIX-${tag}`);
    expect(h).toMatchObject({ reason: "FOREIGN_LINES", schoolId: A, resolvedAt: null });
    expect(h.detail).toMatchObject({ foreignLines: 1, examples: [expect.objectContaining({ reference: `PSK-B1-${tag}`, ownedBy: [B] })] });
    expect(notifications.enqueue).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ recipientId: OWNER, type: "OPERATOR_ALERT", title: `Settlement S-MIX-${tag} held — not shown to any school` }));
  });

  it("holds a settlement with a charge Paystack says was split to another subaccount, even one our records do not know", async () => {
    settle(`S-SPLIT-${tag}`, SUB_A, [line(`PSK-UNKNOWN-${tag}`, 5_000, { subaccountCode: SUB_B })]);
    await sync.sync("MANUAL");
    expect((await holdOf(`S-SPLIT-${tag}`))[0]).toMatchObject({ reason: "FOREIGN_LINES" });
  });

  it("holds an unknown subaccount and mixed currencies; keeps the platform's own account from every school; waits for a pending one", async () => {
    settle(`S-NOBODY-${tag}`, `ACCT_Z_${tag}`, [line(`PSK-Z-${tag}`, 1_000)]);
    settle(`S-CUR-${tag}`, SUB_A, [line(`PSK-C1-${tag}`, 1_000), line(`PSK-C2-${tag}`, 1_000, { currency: "GHS" })]);
    settle(`S-PLATFORM-${tag}`, null, [line(`PSK-P-${tag}`, 1_000)]);
    settle(`S-PENDING-${tag}`, SUB_A, [line(`PSK-PEND-${tag}`, 2_000)], { status: "pending" });
    const r = await sync.sync("MANUAL");
    expect((await holdOf(`S-NOBODY-${tag}`))[0].reason).toBe("UNKNOWN_SUBACCOUNT");
    expect((await holdOf(`S-CUR-${tag}`))[0].reason).toBe("MIXED_CURRENCY");
    expect(r.platformAccount).toBeGreaterThanOrEqual(1);
    expect(r.notFinal).toBeGreaterThanOrEqual(1);
    const ids = (await admin.query(`SELECT "providerSettlementId" FROM settlement WHERE "providerSettlementId" = ANY($1)`, [[`S-PLATFORM-${tag}`, `S-PENDING-${tag}`]])).rows;
    expect(ids).toEqual([]);
    // Finished later: recorded on the next run.
    settlements.find((s) => s.id === `S-PENDING-${tag}`)!.status = "success";
    expect((await sync.sync("MANUAL")).recorded).toBe(1);
  });

  it("retries a settlement whose charges could not all be read — it is not held", async () => {
    settle(`S-PART-${tag}`, SUB_A, [line(`PSK-PART-${tag}`, 3_000)], {}, false);
    const r = await sync.sync("MANUAL");
    expect(r.failed).toBe(1);
    expect(await holdOf(`S-PART-${tag}`)).toEqual([]);
    charges.get(`S-PART-${tag}`)!.complete = true;
    expect((await sync.sync("MANUAL")).recorded).toBe(1);
  });

  it("records nothing twice on a re-run, and tries a resolved hold again", async () => {
    const before = Number(((await admin.query(`SELECT count(*) AS n FROM settlement_transaction WHERE "schoolId" = $1`, [A])).rows[0] as { n: string }).n);
    const r = await sync.sync("MANUAL");
    expect(r.recorded).toBe(0);
    expect(r.alreadyRecorded).toBeGreaterThanOrEqual(3);
    expect(r.stillHeld).toBeGreaterThanOrEqual(4);
    expect(Number(((await admin.query(`SELECT count(*) AS n FROM settlement_transaction WHERE "schoolId" = $1`, [A])).rows[0] as { n: string }).n)).toBe(before);
    // The operator fixes the cause (here: B's charge is shown to really be A's)...
    const [h] = await holdOf(`S-MIX-${tag}`);
    const holdId = ((await admin.query(`SELECT id FROM settlement_hold WHERE "providerSettlementId" = $1 AND "resolvedAt" IS NULL`, [`S-MIX-${tag}`])).rows[0] as { id: string }).id;
    expect(h.resolvedAt).toBeNull();
    await sync.resolveHold({ schoolId: A, userId: OWNER, roles: ["super_admin"], permissions: [] } as never, holdId, "mis-filed charge corrected");
    charges.set(`S-MIX-${tag}`, { lines: [line(`PSK-A1-${tag}-again`, 100_000)], complete: true });
    expect((await sync.sync("MANUAL")).recorded).toBe(1);
    expect((await sync.listHolds({ open: false })).items.some((x) => x.providerSettlementId === `S-MIX-${tag}`)).toBe(true);
  });

  it("does not let another school's row mark a settlement 'already recorded' — it is recorded for the school it was paid to", async () => {
    // B's office imports a file naming a PAYSTACK settlement id that A will
    // later be paid under: ids are per school, and guessable.
    await admin.query(
      `INSERT INTO settlement (id,"schoolId",provider,"providerSettlementId","settledOn",currency,"grossMinor","feeMinor","netMinor",source)
       VALUES (gen_random_uuid(),$1,'PAYSTACK',$2,'2026-10-01','NGN',1,0,1,'CSV')`,
      [B, `S-PRE-${tag}`],
    );
    await gatewayPayment(A, PUPIL_A, STAFF_A, `PSK-PRE-${tag}`, 400_000, 10);
    settle(`S-PRE-${tag}`, SUB_A, [line(`PSK-PRE-${tag}`, 400_000)], { totalMinor: 400_000 });
    const r = await sync.sync("MANUAL");
    expect(r.failed).toBe(0);
    const a = await reads.list(finance(A, STAFF_A) as never, {});
    expect(a.items.find((x) => x.providerSettlementId === `S-PRE-${tag}`)).toMatchObject({ source: "API", lineCount: 1 });
  });

  it("records a day whose total passes what an int4 holds — NGN 30m across two charges", async () => {
    // Each charge fits a line; their SUM (3,000,000,000 kobo) does not fit int4.
    settle(`S-BIG-${tag}`, SUB_A, [line(`PSK-BIG1-${tag}`, 1_500_000_000), line(`PSK-BIG2-${tag}`, 1_500_000_000)], { totalMinor: 3_000_000_000 });
    const r = await sync.sync("MANUAL");
    expect(r.failed).toBe(0);
    const big = (await reads.list(finance(A, STAFF_A) as never, {})).items.find((x) => x.providerSettlementId === `S-BIG-${tag}`);
    expect(big).toMatchObject({ grossMinor: 3_000_000_000, reportedTotalMinor: 3_000_000_000, totalsAgree: true });
  });

  it("a settlement under a school's OLD subaccount code is still that school's — not held as unknown", async () => {
    // A charge taken before the school changed its account settles under the
    // code it had then; the history maps it back.
    const OLD = `ACCT_OLD_${tag}`;
    await admin.query(
      `INSERT INTO school_settlement_account (id,"schoolId",status,"bankCode","accountLast4","subaccountCode","appliedAt","updatedAt")
       VALUES (gen_random_uuid(),$1,'SUPERSEDED','058','1234',$2,now() - interval '30 days',now())`,
      [A, OLD],
    );
    await gatewayPayment(A, PUPIL_A, STAFF_A, `PSK-OLD-${tag}`, 250_000, 10);
    settle(`S-OLD-${tag}`, OLD, [line(`PSK-OLD-${tag}`, 250_000, { subaccountCode: OLD })], { totalMinor: 250_000 });
    const r = await sync.sync("MANUAL");
    expect(r.failed).toBe(0);
    expect(await holdOf(`S-OLD-${tag}`)).toEqual([]);
    expect((await reads.list(finance(A, STAFF_A) as never, {})).items.find((x) => x.providerSettlementId === `S-OLD-${tag}`)).toMatchObject({ source: "API", lineCount: 1 });
  });

  it("lists card payments not seen in any settlement — only once settlements are pulled, only past the grace days", async () => {
    // B has had no settlement pulled: nothing is claimed about B's payments.
    await gatewayPayment(B, PUPIL_B, STAFF_B, `PSK-B-OLD-${tag}`, 70_000, 9);
    expect(await reads.unsettled(finance(B, STAFF_B) as never, {})).toMatchObject({ active: false, items: [] });
    // A: one old and never settled, one too recent, one keyed at the desk (not the provider's).
    const missing = await gatewayPayment(A, PUPIL_A, STAFF_A, `PSK-A-MISSING-${tag}`, 60_000, 8);
    await gatewayPayment(A, PUPIL_A, STAFF_A, `PSK-A-RECENT-${tag}`, 60_000, 2);
    await gatewayPayment(A, PUPIL_A, STAFF_A, `PSK-A-DESK-${tag}`, 60_000, 8, true);
    // The pulled settlement is dated 2026-10-16; the window starts there.
    await admin.query(`UPDATE settlement SET "settledOn" = (now() - interval '20 days')::date WHERE "providerSettlementId" = $1`, [`S-A-${tag}`]);
    const u = await reads.unsettled(finance(A, STAFF_A) as never, {});
    expect(u.active).toBe(true);
    expect(u.items.map((x) => x.paymentId)).toEqual([missing]);
    expect(u.total).toBe(1);
  });

  it("a DRY RUN reports what it would record and hold — gross or net — and writes nothing and tells nobody", async () => {
    process.env.PAYSTACK_SETTLEMENT_SYNC = "dry-run";
    try {
      settlements.length = 0; // this run's listing only
      await gatewayPayment(A, PUPIL_A, STAFF_A, `PSK-DRY-A-${tag}`, 300_000, 3);
      await gatewayPayment(B, PUPIL_B, STAFF_B, `PSK-DRY-B-${tag}`, 70_000, 3);
      const ok = line(`PSK-DRY-A-${tag}`, 300_000);
      settle(`S-DRY-OK-${tag}`, SUB_A, [ok], { totalMinor: ok.amountMinor - ok.feeMinor }); // reported NET of fees
      settle(`S-DRY-MIX-${tag}`, SUB_A, [line(`PSK-DRY-B-${tag}`, 70_000)]);
      settle(`S-DRY-NOBODY-${tag}`, `ACCT_DRY_${tag}`, [line(`PSK-DRY-Z-${tag}`, 1_000)]);
      notifications.enqueue.mockClear();
      const audits = async () => Number(((await admin.query(`SELECT count(*) AS n FROM audit_log WHERE action = 'fee.settlement.pulled' AND "schoolId" = ANY($1)`, [[A, B]])).rows[0] as { n: string }).n);
      const auditsBefore = await audits();

      const r = await sync.sync("MANUAL");

      expect(r).toMatchObject({ dryRun: true, scanned: 3, recorded: 1, held: 2, failed: 0, previewOmitted: 0 });
      expect(r.preview).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ providerSettlementId: `S-DRY-OK-${tag}`, outcome: "RECORD", schoolId: A, lines: 1, matchCounts: { MATCHED: 1 }, totalIs: "NET" }),
          expect.objectContaining({ providerSettlementId: `S-DRY-MIX-${tag}`, outcome: "HOLD", holdReason: "FOREIGN_LINES", schoolId: A }),
          expect.objectContaining({ providerSettlementId: `S-DRY-NOBODY-${tag}`, outcome: "HOLD", holdReason: "UNKNOWN_SUBACCOUNT", schoolId: null }),
        ]),
      );
      // Nothing written, nobody told.
      const ids = [`S-DRY-OK-${tag}`, `S-DRY-MIX-${tag}`, `S-DRY-NOBODY-${tag}`];
      expect((await admin.query(`SELECT 1 FROM settlement WHERE "providerSettlementId" = ANY($1)`, [ids])).rowCount).toBe(0);
      expect((await admin.query(`SELECT 1 FROM settlement_hold WHERE "providerSettlementId" = ANY($1)`, [ids])).rowCount).toBe(0);
      expect(notifications.enqueue).not.toHaveBeenCalled();
      expect(await audits()).toBe(auditsBefore);

      // Switched on, the same listing is recorded and held for real.
      process.env.PAYSTACK_SETTLEMENT_SYNC = "on";
      const live = await sync.sync("MANUAL");
      expect(live).toMatchObject({ recorded: 1, held: 2 });
      expect(live.dryRun).toBeUndefined();
    } finally {
      process.env.PAYSTACK_SETTLEMENT_SYNC = "on";
    }
  });

  it("lets no school read a hold — at the database", async () => {
    const c = await app.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SELECT set_config('app.current_school_id', $1, true)`, [A]);
      await expect(c.query(`SELECT count(*) FROM settlement_hold`)).rejects.toMatchObject({ code: "42501" });
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }
  });
});
