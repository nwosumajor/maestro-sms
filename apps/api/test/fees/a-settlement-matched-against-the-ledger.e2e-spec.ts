// =============================================================================
// A settlement, matched against the ledger (finance stage 7c)
// =============================================================================
// What a provider paid into the school's bank, imported from the template and
// compared with what we recorded. Real Postgres, payments posted through
// FeesService:
//   1. every line is matched by the one rule — matched, a different amount,
//      held but not posted, another currency, ours but not a bill, nothing;
//   2. the SAME reference in another school is not ours — never matched;
//   3. the same file twice is the first import; a settlement already held is
//      skipped and named, never doubled; a reference settled twice is DUPLICATE;
//   4. a file with any bad line imports NOTHING;
//   5. a payment posted later is matched by a re-match;
//   6. the provider's figures cannot be edited, and nothing can be deleted;
//   7. 20,000 lines land in one transaction, inside its timeout;
//   8. a parent gets 404.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "settlement-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { WorkflowService } from "../../src/workflow/workflow.service";
import { WorkflowHooksService } from "../../src/workflow/workflow-hooks.service";
import { FeesService } from "../../src/fees/fees.service";
import { AllocationService } from "../../src/fees/allocation.service";
import { SettlementImportService } from "../../src/fees/settlement-import.service";

jest.setTimeout(240_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("a settlement, matched against the ledger (real Postgres)", () => {
  let admin: Pool;
  let app: Pool;
  let fees: FeesService;
  let svc: SettlementImportService;
  const S = randomUUID();
  const OTHER = randomUUID();
  const BURSAR = randomUUID();
  const OTHER_STAFF = randomUUID();
  const ADA = randomUUID();
  const PARENT = randomUUID();
  const tag = S.slice(0, 6);
  const notifications = { enqueue: jest.fn(async () => ({})), enqueueMany: jest.fn(async () => ({ created: 0, failed: 0 })), notifyPermissionHolders: jest.fn(async () => 0) };
  const bursar = { schoolId: S, userId: BURSAR, roles: ["bursar"], permissions: ["fee.read", "fee.manage", "fee.reconcile.read", "fee.reconcile.manage"] };
  const parent = { schoolId: S, userId: PARENT, roles: ["parent"], permissions: ["fee.read"] };
  const ref = (s: string) => `${s}-${tag}`;

  const bill = async (school: string, creator: string, total: number) => {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","issuedAt","updatedAt")
       VALUES ($1,$2,$3,$4,'ISSUED','NGN',$5,'2027-01-10'::date,$6,now(),now())`,
      [id, school, school === S ? ADA : creator, `SET-${id.slice(0, 6)}`, total, creator],
    );
    return id;
  };
  const csv = (rows: Array<[string, string, string, string, string, string]>) =>
    ["settlement_id,settled_on,currency,reference,amount,fee", ...rows.map((r) => r.join(","))].join("\n");
  const statusOf = async (reference: string) =>
    (await admin.query(`SELECT "matchStatus", "expectedMinor", "matchedPaymentId" FROM settlement_transaction WHERE "schoolId" = $1 AND "providerReference" = $2 ORDER BY "createdAt"`, [S, reference])).rows as Array<{ matchStatus: string; expectedMinor: number | null; matchedPaymentId: string | null }>;

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    app = new Pool({ connectionString: APP_URL });
    for (const [id, slug] of [[S, "set-"], [OTHER, "seto-"]]) {
      await admin.query(`INSERT INTO school (id,name,slug,status,currency,"paymentApprovalThresholdMinor","updatedAt") VALUES ($1,'Settlements',$2,'ACTIVE','NGN',1000000000,now())`, [id, slug + id.slice(0, 8)]);
    }
    for (const [u, sch, n] of [[BURSAR, S, "Bursar"], [ADA, S, "Ada Obi"], [PARENT, S, "Mrs Obi"], [OTHER_STAFF, OTHER, "Other"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, sch, `${u}@set.test`, n]);
    }
    const tenant = new PrismaTenantService();
    const audit = new AuditLogService();
    const hooks = new WorkflowHooksService();
    const workflow = new WorkflowService(tenant as never, hooks, notifications as never, {} as never, audit);
    const allocation = new AllocationService(tenant as never, audit, workflow, hooks, notifications as never);
    const region = { forSchool: async () => ({ currency: "NGN", timezone: "Africa/Lagos", locale: "en-NG" }) };
    fees = new FeesService(tenant as never, audit, notifications as never, { isConfigured: () => false } as never, region as never, allocation);
    svc = new SettlementImportService(tenant as never, audit, { requestSettlementConfirmation: jest.fn(async () => ({ awaiting: 0, requestId: null, reason: null })) } as never);

    // The ledger the settlement is compared with.
    await fees.recordPayment(bursar as never, await bill(S, BURSAR, 1_500_000), { amountMinor: 1_500_000, method: "CARD", reference: ref("OK") });
    await fees.recordPayment(bursar as never, await bill(S, BURSAR, 900_000), { amountMinor: 900_000, method: "CARD", reference: ref("SHORT") });
    // What the gateway was asked to charge — the bill plus a fee the payer bore.
    const feeBill = await bill(S, BURSAR, 1_000_000);
    const feePay = (await fees.recordPayment(bursar as never, feeBill, { amountMinor: 1_000_000, method: "CARD", reference: ref("FEE") })) as { id: string };
    await admin.query(
      `INSERT INTO payment_attempt (id,"schoolId","invoiceId","payerId",provider,reference,"idempotencyKey",currency,"invoiceAmountMinor","chargedMinor","platformFeeMinor",status,"paymentId","updatedAt")
       VALUES ($1,$2,$3,$4,'PAYSTACK',$5,$6,'NGN',1000000,1015000,15000,'SUCCEEDED',$7,now())`,
      [randomUUID(), S, feeBill, BURSAR, ref("FEE"), "ik-" + tag, feePay.id],
    ).catch(async (e) => {
      // The attempt table's exact columns are the stage-4 contract; fail loudly if it moved.
      throw new Error(`payment_attempt fixture: ${(e as Error).message}`);
    });
    // Held for approval: recorded, not posted.
    await admin.query(`UPDATE school SET "paymentApprovalThresholdMinor" = 1 WHERE id = $1`, [S]);
    await fees.recordPayment(bursar as never, await bill(S, BURSAR, 300_000), { amountMinor: 300_000, method: "BANK_TRANSFER", reference: ref("HELD") });
    await admin.query(`UPDATE school SET "paymentApprovalThresholdMinor" = 1000000000 WHERE id = $1`, [S]);
    // A credit purchase of ours.
    await admin.query(`INSERT INTO student_credit_entry (id,"schoolId","studentId","deltaMinor",reason,currency,reference) VALUES ($1,$2,$3,50000,'PREPAY','NGN',$4)`, [randomUUID(), S, ADA, ref("CREDIT")]);
    // The SAME reference, in ANOTHER school: not ours.
    await admin.query(
      `WITH p AS (INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,reference,"recordedById",status) VALUES ($1,$2,$3,700000,'CARD',$4,$5,'POSTED') RETURNING id)
       INSERT INTO payment_allocation (id,"schoolId","paymentId","invoiceId","amountMinor","allocatedById") SELECT gen_random_uuid(), $2, p.id, $3, 700000, $5 FROM p`,
      [randomUUID(), OTHER, await bill(OTHER, OTHER_STAFF, 700_000), ref("ELSEWHERE"), OTHER_STAFF],
    );
  });

  afterAll(async () => {
    for (const sch of [S, OTHER]) {
      for (const t of ["audit_log", "reconciliation_case", "settlement_transaction", "settlement", "settlement_import", "student_credit_entry", "payment_attempt", "receipt", "payment_allocation", "payment", "invoice", "document_sequence"]) {
        await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [sch]);
      }
    }
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = ANY($1)`, [[S, OTHER]]);
    await admin.query(`DELETE FROM school WHERE id = ANY($1)`, [[S, OTHER]]);
    await app.end();
    await admin.end();
    await prisma.$disconnect();
  });

  const FIRST = csv([
    [`STL-1-${tag}`, "2026-10-15", "NGN", ref("OK"), "15000.00", "225.00"],
    [`STL-1-${tag}`, "2026-10-15", "NGN", ref("SHORT"), "8500.00", "127.50"],
    [`STL-1-${tag}`, "2026-10-15", "NGN", ref("FEE"), "10150.00", "152.25"],
    [`STL-1-${tag}`, "2026-10-15", "NGN", ref("HELD"), "3000.00", "0"],
    [`STL-1-${tag}`, "2026-10-15", "NGN", ref("CREDIT"), "500.00", "0"],
    [`STL-1-${tag}`, "2026-10-15", "NGN", ref("ELSEWHERE"), "7000.00", "105.00"],
    [`STL-1-${tag}`, "2026-10-15", "NGN", ref("LATER"), "2000.00", "30.00"],
  ]);

  it("matches every line by the one rule — and another school's reference is not ours", async () => {
    const r = await svc.importCsv(bursar as never, { provider: "PAYSTACK", fileName: "oct.csv", content: FIRST });
    expect(r).toMatchObject({ alreadyImported: false, settlementsCreated: 1, settlementsSkipped: [], linesImported: 7 });
    expect(r.matchCounts).toEqual({ MATCHED: 2, AMOUNT_MISMATCH: 1, NOT_POSTED: 1, OTHER: 1, UNMATCHED: 2 });
    expect((await statusOf(ref("OK")))[0]).toMatchObject({ matchStatus: "MATCHED", expectedMinor: 1_500_000 });
    expect((await statusOf(ref("SHORT")))[0]).toMatchObject({ matchStatus: "AMOUNT_MISMATCH", expectedMinor: 900_000 });
    expect((await statusOf(ref("FEE")))[0]).toMatchObject({ matchStatus: "MATCHED", expectedMinor: 1_015_000 });
    expect((await statusOf(ref("HELD")))[0].matchStatus).toBe("NOT_POSTED");
    expect((await statusOf(ref("CREDIT")))[0].matchStatus).toBe("OTHER");
    expect((await statusOf(ref("ELSEWHERE")))[0]).toMatchObject({ matchStatus: "UNMATCHED", matchedPaymentId: null });
    const s = (await admin.query(`SELECT "grossMinor"::float8 AS "grossMinor","feeMinor"::float8 AS "feeMinor","netMinor"::float8 AS "netMinor","settledOn"::text FROM settlement WHERE "schoolId" = $1`, [S])).rows[0];
    expect(s).toEqual({ grossMinor: 4_615_000, feeMinor: 63_975, netMinor: 4_551_025, settledOn: "2026-10-15" });
  });

  it("treats the same file twice as the first import, skips a settlement already held, and marks a charge settled twice", async () => {
    const again = await svc.importCsv(bursar as never, { provider: "PAYSTACK", content: FIRST });
    expect(again).toMatchObject({ alreadyImported: true, settlementsCreated: 1, linesImported: 7 });
    const SECOND = csv([
      [`STL-1-${tag}`, "2026-10-15", "NGN", ref("OK"), "15000.00", "225.00"],
      [`STL-2-${tag}`, "2026-10-16", "NGN", ref("OK"), "15000.00", "225.00"],
    ]);
    const r = await svc.importCsv(bursar as never, { provider: "PAYSTACK", content: SECOND });
    expect(r).toMatchObject({ alreadyImported: false, settlementsCreated: 1, settlementsSkipped: [`STL-1-${tag}`], linesImported: 1, matchCounts: { DUPLICATE: 1 } });
    expect((await statusOf(ref("OK"))).map((x) => x.matchStatus)).toEqual(["MATCHED", "DUPLICATE"]);
    expect(Number((await admin.query(`SELECT count(*) AS n FROM settlement WHERE "schoolId" = $1`, [S])).rows[0].n)).toBe(2);
  });

  it("imports NOTHING from a file with one bad line", async () => {
    const before = Number((await admin.query(`SELECT count(*) AS n FROM settlement_transaction WHERE "schoolId" = $1`, [S])).rows[0].n);
    const bad = csv([
      [`STL-3-${tag}`, "2026-10-17", "NGN", ref("X1"), "100.00", "0"],
      [`STL-3-${tag}`, "2026-10-17", "NGN", ref("X2"), "100.001", "0"],
    ]);
    await expect(svc.importCsv(bursar as never, { provider: "PAYSTACK", content: bad })).rejects.toMatchObject({
      status: 400,
      response: expect.objectContaining({ errors: [expect.objectContaining({ line: 3 })] }),
    });
    expect(Number((await admin.query(`SELECT count(*) AS n FROM settlement_transaction WHERE "schoolId" = $1`, [S])).rows[0].n)).toBe(before);
  });

  it("matches a payment posted later, on a re-match — and leaves a settled fact alone", async () => {
    await fees.recordPayment(bursar as never, await bill(S, BURSAR, 200_000), { amountMinor: 200_000, method: "CARD", reference: ref("LATER") });
    const sid = ((await admin.query(`SELECT id FROM settlement WHERE "providerSettlementId" = $1`, [`STL-1-${tag}`])).rows[0] as { id: string }).id;
    const r = await svc.rematch(bursar as never, sid);
    expect(r.changed).toBe(1);
    expect((await statusOf(ref("LATER")))[0].matchStatus).toBe("MATCHED");
    expect((await statusOf(ref("ELSEWHERE")))[0].matchStatus).toBe("UNMATCHED");
    const detail = await svc.detail(bursar as never, sid, { status: "AMOUNT_MISMATCH" });
    expect(detail.lines).toEqual([expect.objectContaining({ providerReference: ref("SHORT"), differenceMinor: 50_000, studentName: "Ada Obi" })]);
    expect(detail.total).toBe(1);
  });

  it("lists settlements with the school's line counts, and a parent gets 404", async () => {
    const page = await svc.list(bursar as never, {});
    expect(page.total).toBe(2);
    expect(page.lineCounts).toMatchObject({ MATCHED: 3, DUPLICATE: 1, UNMATCHED: 1 });
    await expect(svc.list(parent as never, {})).rejects.toMatchObject({ status: 404 });
  });

  it("refuses, at the database, an edit of the provider's figures and any delete", async () => {
    const c = await app.connect();
    try {
      for (const [sql, code] of [
        [`UPDATE settlement_transaction SET "amountMinor" = 1 WHERE "schoolId" = $1`, "42501"],
        [`UPDATE settlement SET "grossMinor" = 1 WHERE "schoolId" = $1`, "42501"],
        [`DELETE FROM settlement_transaction WHERE "schoolId" = $1`, "42501"],
      ] as const) {
        await c.query("BEGIN");
        await c.query(`SELECT set_config('app.current_school_id', $1, true)`, [S]);
        await expect(c.query(sql, [S])).rejects.toMatchObject({ code });
        await c.query("ROLLBACK");
      }
    } finally {
      c.release();
    }
  });

  it("lands a 20,000-line file in one transaction", async () => {
    const rows = Array.from({ length: 20_000 }, (_, i) => [`STL-BIG-${tag}`, "2026-10-20", "NGN", `BIG-${tag}-${i}`, "100.00", "1.50"] as [string, string, string, string, string, string]);
    const started = Date.now();
    const r = await svc.importCsv(bursar as never, { provider: "PAYSTACK", content: csv(rows) });
    const ms = Date.now() - started;
    expect(r).toMatchObject({ settlementsCreated: 1, linesImported: 20_000, matchCounts: { UNMATCHED: 20_000 } });
    // Well inside the import's 60s ceiling — printed so a slowdown is visible.
    // eslint-disable-next-line no-console -- reason: the measurement is the point
    console.log(`20,000-line settlement imported in ${ms} ms`);
    expect(ms).toBeLessThan(60_000);
  });

  it("re-matches thousands of lines in a few set-based statements, not one per line", async () => {
    // 5,000 of the big settlement's charges turn out to be ours after all.
    const inv = await bill(S, BURSAR, 500_000_000);
    await admin.query(
      `WITH p AS (
         INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,reference,"recordedById",status,manual)
         SELECT gen_random_uuid(), $1, $2, 10000, 'CARD', 'BIG-' || $4 || '-' || g, $3, 'POSTED', false FROM generate_series(0, 4999) g
         RETURNING id, "amountMinor")
       INSERT INTO payment_allocation (id,"schoolId","paymentId","invoiceId","amountMinor","allocatedById")
       SELECT gen_random_uuid(), $1, p.id, $2, p."amountMinor", $3 FROM p`,
      [S, inv, BURSAR, tag],
    );
    const sid = ((await admin.query(`SELECT id FROM settlement WHERE "providerSettlementId" = $1`, [`STL-BIG-${tag}`])).rows[0] as { id: string }).id;
    const started = Date.now();
    const r = await svc.rematch(bursar as never, sid);
    const ms = Date.now() - started;
    // eslint-disable-next-line no-console -- reason: the measurement is the point
    console.log(`re-matched 20,000 lines (${r.changed} changed) in ${ms} ms`);
    expect(r).toMatchObject({ rematched: 20_000, changed: 5_000, matchCounts: { MATCHED: 5_000, UNMATCHED: 15_000 } });
    expect(ms).toBeLessThan(30_000);
    // The school-wide counts — a sum of settlements' line counts and the exceptions — still add up.
    const page = await svc.list(bursar as never, {});
    const totalLines = Object.values(page.lineCounts).reduce((n, v) => n + v, 0);
    expect(totalLines).toBe(Number(((await admin.query(`SELECT count(*) AS n FROM settlement_transaction WHERE "schoolId" = $1`, [S])).rows[0] as { n: string }).n));
  });
});
