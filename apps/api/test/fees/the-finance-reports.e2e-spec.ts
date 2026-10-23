// =============================================================================
// The finance reports (plan §12, stage 8d)
// =============================================================================
// Real Postgres, through FinanceReportsService, on a small school whose figures
// are known by hand:
//   1. every report answers with rows and a total PER CURRENCY — a dollar bill is
//      never added to naira;
//   2. a total is over the WHOLE filter, not the page on screen;
//   3. the period is the school's calendar, the end day included; outside it,
//      nothing;
//   4. paid is what reached the bill (allocations); outstanding by class follows
//      the pupil's current class; collected is shared out by category;
//   5. the CSV is the same rows as the screen, money in the currency's own units;
//   6. a family, an unknown report, a missing period: refused.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "finance-reports-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { FINANCE_REPORTS } from "@sms/types";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { FinanceReportsService } from "../../src/fees/finance-reports.service";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("the finance reports (real Postgres)", () => {
  let admin: Pool;
  let svc: FinanceReportsService;
  const S = randomUUID();
  const BURSAR = randomUUID();
  const ADA = randomUUID();
  const BEN = randomUUID();
  const MUM = randomUUID();
  const CLASS_A = randomUUID();
  const SESSION = randomUUID();
  const SCHEDULE = randomUUID();
  const CAT = randomUUID();
  const ITEM = randomUUID();
  const bursar = { schoolId: S, userId: BURSAR, roles: ["bursar"], permissions: ["fee.read", "fee.report.read"] };
  const mum = { schoolId: S, userId: MUM, roles: ["parent"], permissions: ["fee.read", "fee.report.read"] };
  const P = { from: "2026-03-01", to: "2026-03-31" };
  const bills: Record<string, string> = {};

  const bill = async (ref: string, student: string, currency: string, total: number, issued: string, opts: { due?: string; status?: string; line?: "scheduled" | "plain" } = {}) => {
    const id = randomUUID();
    bills[ref] = id;
    await admin.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","issuedAt","updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,$9,$10::timestamp,now())`,
      [id, S, student, ref, opts.status ?? "ISSUED", currency, total, opts.due ?? "2026-04-01", BURSAR, issued],
    );
    await admin.query(
      `INSERT INTO invoice_line_item (id,"schoolId","invoiceId",description,"amountMinor","feeScheduleItemId") VALUES ($1,$2,$3,'Fee',$4,$5)`,
      [randomUUID(), S, id, total, opts.line === "scheduled" ? ITEM : null],
    );
    return id;
  };
  const pay = async (invoiceId: string, amount: number, method: string, paidAt: string, kind = "PAYMENT") => {
    const id = randomUUID();
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      await c.query(`INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,kind,"recordedById",status,"paidAt") VALUES ($1,$2,$3,$4,$5,$6,$7,'POSTED',$8::timestamp)`, [id, S, invoiceId, amount, method, kind, BURSAR, paidAt]);
      await c.query(`INSERT INTO payment_allocation (id,"schoolId","paymentId","invoiceId","amountMinor","allocatedById") VALUES ($1,$2,$3,$4,$5,$6)`, [randomUUID(), S, id, invoiceId, kind === "REFUND" ? -amount : amount, BURSAR]);
      await c.query("COMMIT");
    } finally {
      c.release();
    }
  };

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    await admin.query(`INSERT INTO school (id,name,slug,status,currency,timezone,"updatedAt") VALUES ($1,'Reports',$2,'ACTIVE','NGN','Africa/Lagos',now())`, [S, "fr-" + S.slice(0, 8)]);
    for (const [u, n] of [[BURSAR, "Bursar"], [ADA, "Ada Obi"], [BEN, "Ben Eze"], [MUM, "Mrs Obi"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, S, `${u}@fr.test`, n]);
    }
    await admin.query(`INSERT INTO parent_child (id,"schoolId","parentId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, MUM, ADA]);
    await admin.query(`INSERT INTO class (id,"schoolId",name,"updatedAt") VALUES ($1,$2,'JSS 1A',now())`, [CLASS_A, S]);
    await admin.query(`INSERT INTO enrollment (id,"schoolId","classId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, CLASS_A, ADA]);
    await admin.query(`INSERT INTO academic_session (id,"schoolId",name,"updatedAt") VALUES ($1,$2,'2025/2026',now())`, [SESSION, S]);
    await admin.query(`INSERT INTO fee_category (id,"schoolId",code,name,"updatedAt") VALUES ($1,$2,'TUITION','Tuition',now())`, [CAT, S]);
    await admin.query(`INSERT INTO fee_schedule (id,"schoolId",name,"sessionId",currency,"dueDate","lineageId","createdById","updatedAt") VALUES ($1,$2,'Term 2',$3,'NGN','2026-04-01',$1,$4,now())`, [SCHEDULE, S, SESSION, BURSAR]);
    await admin.query(`INSERT INTO fee_schedule_item (id,"schoolId","scheduleId","categoryId",name,"amountMinor") VALUES ($1,$2,$3,$4,'Tuition',100000)`, [ITEM, S, SCHEDULE, CAT]);

    // March (the period): Ada's tuition 100,000 (scheduled), paid 60,000 by card;
    // Ben's bus 40,000 (not from a schedule), paid in full by cash on the LAST
    // day of the period; Ada's dollar trip 500, unpaid, overdue.
    await bill("FR-TUITION", ADA, "NGN", 100_000, "2026-03-02 09:00", { line: "scheduled", due: "2026-03-20" });
    await pay(bills["FR-TUITION"], 60_000, "CARD", "2026-03-05 10:00");
    await bill("FR-BUS", BEN, "NGN", 40_000, "2026-03-03 09:00");
    await pay(bills["FR-BUS"], 40_000, "CASH", "2026-03-31 22:00");
    await bill("FR-TRIP", ADA, "USD", 500, "2026-03-04 09:00", { due: "2026-03-10" });
    // Outside the period: issued in February, and a payment on 1 April.
    await bill("FR-OLD", BEN, "NGN", 7_000, "2026-02-27 09:00");
    await pay(bills["FR-OLD"], 7_000, "CASH", "2026-04-01 08:00");
    // A refund, a credit balance, a reconciliation case — all in March.
    await admin.query(
      `INSERT INTO refund_request (id,"schoolId",number,"paymentId","invoiceId","studentId","amountMinor",currency,reason,"destinationType","idempotencyKey","requestedById",status,"createdAt","updatedAt")
       VALUES ($1,$2,'RFD-FR-1',(SELECT id FROM payment WHERE "invoiceId" = $3 LIMIT 1),$3,$4,5000,'NGN','overcharged','MANUAL',$5,$6,'REQUESTED','2026-03-10 10:00',now())`,
      [randomUUID(), S, bills["FR-BUS"], BEN, "fr-" + S, BURSAR],
    );
    await admin.query(`INSERT INTO student_credit_entry (id,"schoolId","studentId","deltaMinor",reason,currency,reference) VALUES ($1,$2,$3,2500,'OVERPAYMENT','NGN','fr-cr')`, [randomUUID(), S, BEN]);
    svc = new FinanceReportsService(new PrismaTenantService() as never, new AuditLogService());
  });

  afterAll(async () => {
    for (const t of ["audit_log", "refund_request", "student_credit_entry", "payment_allocation", "receipt", "payment", "invoice_line_item", "invoice", "fee_schedule_item", "fee_schedule", "fee_category", "academic_session", "enrollment", "class", "parent_child"]) {
      await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [S]);
    }
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM school WHERE id = $1`, [S]);
    await admin.end();
    await prisma.$disconnect();
  });

  const totalsOf = (r: { totals: Array<{ currency: string; values: Record<string, number> }> }) => Object.fromEntries(r.totals.map((t) => [t.currency, t.values]));

  it("the invoice register: the period's bills, paid from allocations, a total per currency", async () => {
    const r = await svc.page(bursar as never, "invoice-register", P);
    expect(r.rows.map((x) => x.reference)).toEqual(["FR-TUITION", "FR-BUS", "FR-TRIP"]);
    expect(r.rows[0]).toMatchObject({ pupil: "Ada Obi", className: "JSS 1A", paidMinor: 60_000, outstandingMinor: 40_000, currency: "NGN" });
    expect(r.rows[1]).toMatchObject({ className: "No class" });
    expect(totalsOf(r)).toEqual({
      NGN: { totalMinor: 140_000, paidMinor: 100_000, outstandingMinor: 40_000 },
      USD: { totalMinor: 500, paidMinor: 0, outstandingMinor: 500 },
    });
  });

  it("a page naming pupils is audited like its export; a page of class totals is not", async () => {
    const audited = async (key: string) =>
      Number(((await admin.query(`SELECT count(*)::int AS n FROM audit_log WHERE "schoolId" = $1 AND action = 'fee.report.read' AND "entityId" = $2`, [S, key])).rows[0] as { n: number }).n);
    const [reg, cls] = [await audited("invoice-register"), await audited("outstanding-by-class")];
    await svc.page(bursar as never, "invoice-register", P);
    await svc.page(bursar as never, "outstanding-by-class", {});
    expect(await audited("invoice-register")).toBe(reg + 1);
    expect(await audited("outstanding-by-class")).toBe(cls);
  });

  it("outstanding by class, as at now — overdue by the school's day", async () => {
    const r = await svc.page(bursar as never, "outstanding-by-class", {});
    expect(r.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ className: "JSS 1A", currency: "NGN", pupils: 1, bills: 1, outstandingMinor: 40_000, overdueMinor: 40_000 }),
        expect.objectContaining({ className: "JSS 1A", currency: "USD", outstandingMinor: 500, overdueMinor: 500 }),
      ]),
    );
    expect(r.rows.some((x) => x.className === "No class")).toBe(false);
  });

  it("payment methods: the period's money, the END day included, nothing from outside it", async () => {
    const r = await svc.page(bursar as never, "payment-methods", P);
    expect(r.rows).toEqual([
      expect.objectContaining({ method: "CARD", currency: "NGN", payments: 1, receivedMinor: 60_000, netMinor: 60_000 }),
      // 31 March at 22:00 Lagos is IN; 1 April is not.
      expect.objectContaining({ method: "CASH", currency: "NGN", payments: 1, receivedMinor: 40_000 }),
    ]);
  });

  it("fee-category performance: billed by category, collected shared out by its share of the bill", async () => {
    const r = await svc.page(bursar as never, "fee-category-performance", P);
    const by = Object.fromEntries(r.rows.map((x) => [`${x.category}|${x.currency}`, x]));
    expect(by["Tuition|NGN"]).toMatchObject({ billedMinor: 100_000, netMinor: 100_000, collectedMinor: 60_000, outstandingMinor: 40_000 });
    expect(by["Not from a schedule|NGN"]).toMatchObject({ billedMinor: 40_000, collectedMinor: 40_000, outstandingMinor: 0 });
    expect(by["Not from a schedule|USD"]).toMatchObject({ billedMinor: 500, collectedMinor: 0 });
  });

  it("refunds, credit balances and the rest answer from the same engine", async () => {
    expect((await svc.page(bursar as never, "refunds", P)).rows).toEqual([expect.objectContaining({ number: "RFD-FR-1", pupil: "Ben Eze", amountMinor: 5_000, status: "REQUESTED" })]);
    expect((await svc.page(bursar as never, "credit-balances", {})).rows).toEqual([expect.objectContaining({ pupil: "Ben Eze", currency: "NGN", balanceMinor: 2_500 })]);
    for (const def of FINANCE_REPORTS) {
      const r = await svc.page(bursar as never, def.key, def.window === "period" ? P : {});
      expect(r.key).toBe(def.key);
    }
  });

  it("a total is over the WHOLE filter, not the page on screen", async () => {
    // 150 more bills: the register pages at 100, the total does not.
    for (let i = 0; i < 150; i++) await bill(`FR-MANY-${String(i).padStart(3, "0")}`, BEN, "NGN", 1_000, "2026-03-15 09:00");
    const r = await svc.page(bursar as never, "invoice-register", P);
    expect(r.rows).toHaveLength(100);
    expect(r.total).toBe(153);
    expect(totalsOf(r).NGN.totalMinor).toBe(140_000 + 150_000);
    const page2 = await svc.page(bursar as never, "invoice-register", { ...P, page: 2 });
    expect(page2.rows).toHaveLength(53);
    expect(new Set([...r.rows, ...page2.rows].map((x) => x.reference)).size).toBe(153);
  });

  it("the CSV is the same rows as the screen, money in the currency's own units", async () => {
    let csv = "";
    for await (const chunk of svc.csv(bursar as never, "invoice-register", P)) csv += chunk;
    const lines = csv.trim().split("\n");
    const header = lines.findIndex((l) => l.startsWith('"Issued"'));
    const rows = lines.slice(header + 1);
    expect(rows).toHaveLength(153);
    expect(lines[1]).toContain("Period 2026-03-01 to 2026-03-31");
    const tuition = rows.find((l) => l.includes("FR-TUITION"))!;
    expect(tuition).toContain('"1000.00"'); // 100,000 kobo is ₦1,000.00 — scaled by the currency, never by guess
    expect(rows.find((l) => l.includes("FR-TRIP"))).toContain('"5.00"');
  });

  it("refuses a family, an unknown report and a missing period", async () => {
    await expect(svc.page(mum as never, "invoice-register", P)).rejects.toMatchObject({ status: 404 });
    await expect(svc.page(bursar as never, "nope", P)).rejects.toMatchObject({ status: 404 });
    await expect(svc.page(bursar as never, "invoice-register", {})).rejects.toMatchObject({ status: 400 });
    await expect(svc.page(bursar as never, "invoice-register", { from: "2026-03-31", to: "2026-03-01" })).rejects.toMatchObject({ status: 400 });
    await expect(svc.page(bursar as never, "invoice-register", { from: "2026-02-31", to: "2026-03-01" })).rejects.toMatchObject({ status: 400 });
  });
});
