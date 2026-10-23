// =============================================================================
// Allocation — one payment across invoices, moves, cancel into credit (5b)
// =============================================================================
// Finance stage 5b, real engine, real Postgres. Drives:
//   1. one payment spread over a pupil's invoices — oldest due first, or the
//      invoices chosen in the order chosen — and an excess that becomes credit
//      only when the recorder says so;
//   2. it cannot reach another pupil's bill or another currency's;
//   3. a cashier's payment across invoices waits, and is placed at APPROVAL
//      against the balances as they are then;
//   4. moving money between a pupil's invoices is maker-checker, done by
//      REVERSAL (the history stays), refused where it would not hold — and an
//      approval that no longer holds changes nothing;
//   5. cancelling an invoice that holds money is maker-checker and moves the
//      money into the pupil's credit; refused at approval if it changed;
//   6. through all of it, every payment's money is applied in full and the
//      ledger agrees with itself.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "allocation-moves-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { WorkflowService } from "../../src/workflow/workflow.service";
import { WorkflowHooksService } from "../../src/workflow/workflow-hooks.service";
import { FeesService } from "../../src/fees/fees.service";
import { AllocationService } from "../../src/fees/allocation.service";

jest.setTimeout(180_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("allocation: across invoices, moves, cancel into credit (real Postgres)", () => {
  let admin: Pool;
  let fees: FeesService;
  let allocation: AllocationService;
  let workflow: WorkflowService;
  const S = randomUUID();
  const MAKER = randomUUID();
  const CHECKER = randomUUID();
  const CASHIER = randomUUID();
  const PARENT = randomUUID();
  const ADA = randomUUID();
  const BOLA = randomUUID();
  const APPROVER_ROLE = randomUUID();
  const notifications = {
    enqueueMany: jest.fn(async () => ({ created: 0, failed: 0 })),
    notifyPermissionHolders: jest.fn(async () => 0),
    enqueue: jest.fn(async () => ({})),
  };
  const maker = { schoolId: S, userId: MAKER, roles: ["accountant"], permissions: ["fee.read", "fee.manage", "workflow.create", "workflow.read"] };
  const checker = { schoolId: S, userId: CHECKER, roles: ["bursar"], permissions: ["fee.read", "fee.manage", "fee.approve", "workflow.read", "workflow.create"] };
  const cashier = { schoolId: S, userId: CASHIER, roles: ["cashier"], permissions: ["fee.read", "fee.payment.record"] };
  const parent = { schoolId: S, userId: PARENT, roles: ["parent"], permissions: ["fee.read"] };
  const inv: Record<string, string> = {};

  const invoice = async (key: string, student: string, total: number, due: string, currency = "NGN") => {
    const id = randomUUID();
    inv[key] = id;
    await admin.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","issuedAt","updatedAt")
       VALUES ($1,$2,$3,$4,'ISSUED',$5,$6,$7::date,$8,now(),now())`,
      [id, S, student, `AM-${key}-${S.slice(0, 4)}`, currency, total, due, MAKER],
    );
    return id;
  };
  const state = async (key: string) =>
    (
      await admin.query(
        `SELECT i.status::text AS status, COALESCE((SELECT SUM("amountMinor") FROM payment_allocation WHERE "invoiceId" = i.id), 0)::int AS paid FROM invoice i WHERE i.id = $1`,
        [inv[key]],
      )
    ).rows[0] as { status: string; paid: number };
  const credit = async (student: string, reason?: string) =>
    (
      await admin.query(
        `SELECT COALESCE(SUM("deltaMinor"),0)::int AS v FROM student_credit_entry WHERE "studentId" = $1 ${reason ? `AND reason = '${reason}'` : ""}`,
        [student],
      )
    ).rows[0].v as number;
  const approve = (requestId: string) => workflow.review(checker as never, requestId, "APPROVE");

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    // A threshold well above these amounts, so a fee.manage holder's payment
    // posts at once and only the cashier's waits.
    await admin.query(
      `INSERT INTO school (id,name,slug,status,currency,"paymentApprovalThresholdMinor","updatedAt") VALUES ($1,'AM',$2,'ACTIVE','NGN',100000000,now())`,
      [S, "am-" + S.slice(0, 8)],
    );
    for (const [u, n] of [[MAKER, "Maker"], [CHECKER, "Checker"], [CASHIER, "Cashier"], [PARENT, "Mrs Obi"], [ADA, "Ada"], [BOLA, "Bola"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, S, `${u}@am.test`, n]);
    }
    const role = async (name: string) =>
      ((await admin.query(`INSERT INTO role (id,name) VALUES (gen_random_uuid(),$1) ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name RETURNING id`, [name])).rows[0] as { id: string }).id;
    const studentRole = await role("student");
    for (const u of [ADA, BOLA]) await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, u, studentRole]);
    const perm = await admin.query(`INSERT INTO permission (id,key) VALUES (gen_random_uuid(),'fee.approve') ON CONFLICT (key) DO UPDATE SET key=EXCLUDED.key RETURNING id`);
    await admin.query(`INSERT INTO role (id,name) VALUES ($1,$2)`, [APPROVER_ROLE, "am-approver-" + APPROVER_ROLE.slice(0, 8)]);
    await admin.query(`INSERT INTO role_permission ("roleId","permissionId") VALUES ($1,$2)`, [APPROVER_ROLE, (perm.rows[0] as { id: string }).id]);
    await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, CHECKER, APPROVER_ROLE]);
    await admin.query(`INSERT INTO parent_child (id,"schoolId","parentId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, PARENT, ADA]);
    await invoice("A", ADA, 50_000, "2027-01-10");
    await invoice("B", ADA, 30_000, "2027-02-10");
    await invoice("C", ADA, 20_000, "2027-03-10");
    await invoice("U", ADA, 9_000, "2027-01-01", "USD");
    await invoice("X", BOLA, 10_000, "2027-01-01");

    const tenant = new PrismaTenantService() as never;
    const audit = new AuditLogService();
    const hooks = new WorkflowHooksService();
    const storage = { download: async () => null, presignUpload: async () => ({ url: "" }), presignDownload: async () => ({ url: "" }), delete: async () => undefined };
    workflow = new WorkflowService(tenant, hooks, notifications as never, storage as never, audit);
    allocation = new AllocationService(tenant, audit, workflow, hooks, notifications as never);
    const region = { forSchool: async () => ({ currency: "NGN", timezone: "Africa/Lagos" }) } as never;
    fees = new FeesService(tenant, audit, notifications as never, { isConfigured: () => false } as never, region, allocation);
  });

  afterAll(async () => {
    const q = (sql: string) => admin.query(sql, [S]);
    for (const t of ["notification", "audit_log", "workflow_audit_log", "workflow_request", "student_credit_entry", "receipt", "document_sequence", "payment_allocation", "payment", "invoice", "parent_child", "user_role"]) {
      await q(`DELETE FROM ${t} WHERE "schoolId" = $1`);
    }
    await admin.query(`DELETE FROM role_permission WHERE "roleId" = $1`, [APPROVER_ROLE]);
    await admin.query(`DELETE FROM role WHERE id = $1`, [APPROVER_ROLE]);
    await q(`DELETE FROM "user" WHERE "schoolId" = $1`);
    await q(`DELETE FROM school WHERE id = $1`);
    await admin.end();
    await prisma.$disconnect();
  });

  let firstPayment = "";

  it("lists a pupil's open invoices per currency, oldest due first — finance only", async () => {
    const open = await fees.openInvoicesFor(maker as never, ADA);
    expect(open.currencies.map((c) => c.currency)).toEqual(["NGN", "USD"]);
    expect(open.currencies[0].invoices.map((i) => i.id)).toEqual([inv.A, inv.B, inv.C]);
    await expect(fees.openInvoicesFor(parent as never, ADA)).rejects.toMatchObject({ status: 404 });
  });

  it("spreads one payment oldest-due first, and says where it went", async () => {
    const r = await fees.recordPaymentAcross(maker as never, ADA, { amountMinor: 60_000, currency: "NGN", method: "CASH" });
    firstPayment = r.paymentId;
    expect(r).toMatchObject({ status: "POSTED", excessMinor: 0 });
    expect(r.lines.map((l) => [l.invoiceId, l.amountMinor])).toEqual([[inv.A, 50_000], [inv.B, 10_000]]);
    expect(await state("A")).toEqual({ status: "PAID", paid: 50_000 });
    expect(await state("B")).toEqual({ status: "PARTIALLY_PAID", paid: 10_000 });
    // ONE receipt to the family, naming both bills.
    const receipts = notifications.enqueueMany.mock.calls.filter((c) => (c as unknown[])[2] && ((c as unknown[])[2] as { type: string }).type === "PAYMENT_RECEIVED");
    expect(receipts).toHaveLength(1);
    expect(((receipts[0] as unknown[])[2] as { body: string }).body).toMatch(new RegExp(`AM-A.*AM-B`));
  });

  it("follows the invoices chosen, in the order chosen", async () => {
    const r = await fees.recordPaymentAcross(maker as never, ADA, { amountMinor: 25_000, currency: "NGN", method: "BANK_TRANSFER", invoiceIds: [inv.C, inv.B] });
    expect(r.lines.map((l) => [l.invoiceId, l.amountMinor])).toEqual([[inv.C, 20_000], [inv.B, 5_000]]);
    expect(await state("C")).toEqual({ status: "PAID", paid: 20_000 });
    expect(await state("B")).toEqual({ status: "PARTIALLY_PAID", paid: 15_000 });
  });

  it("refuses an excess unless the recorder says to keep it as credit — then keeps it", async () => {
    await expect(fees.recordPaymentAcross(maker as never, ADA, { amountMinor: 40_000, currency: "NGN", method: "CASH" })).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/more than .* owe/),
    });
    const r = await fees.recordPaymentAcross(maker as never, ADA, { amountMinor: 40_000, currency: "NGN", method: "CASH", excessToCredit: true });
    expect(r).toMatchObject({ excessMinor: 25_000 });
    expect(await state("B")).toEqual({ status: "PAID", paid: 30_000 });
    expect(await credit(ADA, "OVERPAYMENT")).toBe(25_000);
  });

  it("cannot reach another pupil's bill or another currency's", async () => {
    await invoice("D", ADA, 40_000, "2027-04-10");
    await expect(fees.recordPaymentAcross(maker as never, ADA, { amountMinor: 1_000, currency: "NGN", method: "CASH", invoiceIds: [inv.X] })).rejects.toMatchObject({ status: 400 });
    await expect(fees.recordPaymentAcross(maker as never, ADA, { amountMinor: 1_000, currency: "NGN", method: "CASH", invoiceIds: [inv.U] })).rejects.toMatchObject({ status: 400 });
    await expect(fees.recordPaymentAcross(maker as never, BOLA, { amountMinor: 1_000, currency: "NGN", method: "CASH", invoiceIds: [inv.D] })).rejects.toMatchObject({ status: 400 });
    await expect(fees.recordPaymentAcross(parent as never, ADA, { amountMinor: 1_000, currency: "NGN", method: "CASH" })).rejects.toMatchObject({ status: 404 });
  });

  it("a cashier's payment across invoices waits, and is placed at approval against the balances then", async () => {
    const r = await fees.recordPaymentAcross(cashier as never, ADA, { amountMinor: 30_000, currency: "NGN", method: "CASH", invoiceIds: [inv.D] });
    expect(r.status).toBe("PENDING_APPROVAL");
    expect(await state("D")).toEqual({ status: "ISSUED", paid: 0 });
    // The pending 30,000 is already committed against D: only 10,000 is free,
    // so 25,000 more is an excess — refused without the credit flag.
    await expect(
      fees.recordPaymentAcross(maker as never, ADA, { amountMinor: 25_000, currency: "NGN", method: "CASH", invoiceIds: [inv.D] }),
    ).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/15,000|more than/) });
    // While it waits, D is part-paid by somebody else.
    await fees.recordPaymentAcross(maker as never, ADA, { amountMinor: 10_000, currency: "NGN", method: "CASH", invoiceIds: [inv.D] });
    expect(await state("D")).toEqual({ status: "PARTIALLY_PAID", paid: 10_000 });
    await expect(fees.approvePayment(cashier as never, r.paymentId)).rejects.toMatchObject({ status: 403 });
    const before = await credit(ADA);
    const approved = (await fees.approvePayment(checker as never, r.paymentId)) as { lines?: unknown[]; excessMinor?: number };
    expect(approved.excessMinor).toBe(0);
    expect(await state("D")).toEqual({ status: "PAID", paid: 40_000 });
    expect(await credit(ADA)).toBe(before);
  });

  it("moves money between a pupil's invoices only with a second fee approver, by reversal", async () => {
    await invoice("E", ADA, 30_000, "2027-05-10");
    // First payment: A 50,000 + B 10,000. Move 20,000 of it from A to E.
    const asked = await allocation.requestReallocation(maker as never, firstPayment, { fromInvoiceId: inv.A, toInvoiceId: inv.E, amountMinor: 20_000, reason: "keyed against the wrong term" });
    expect(await state("A")).toEqual({ status: "PAID", paid: 50_000 }); // nothing moves on asking
    await expect(allocation.requestReallocation(maker as never, firstPayment, { fromInvoiceId: inv.A, toInvoiceId: inv.E, amountMinor: 1_000, reason: "again" })).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/already waiting/),
    });
    await expect(workflow.review(maker as never, asked.requestId, "APPROVE")).rejects.toBeTruthy();
    await approve(asked.requestId);
    expect(await state("A")).toEqual({ status: "PARTIALLY_PAID", paid: 30_000 });
    expect(await state("E")).toEqual({ status: "PARTIALLY_PAID", paid: 20_000 });
    const rows = (await admin.query(`SELECT "invoiceId", "amountMinor", "reversesId" FROM payment_allocation WHERE "paymentId" = $1 ORDER BY "createdAt", id`, [firstPayment])).rows;
    // The original A row is reversed by a row NAMING it — never updated.
    const reversal = rows.find((r) => r.reversesId);
    expect(reversal).toMatchObject({ invoiceId: inv.A, amountMinor: -50_000 });
    expect(rows.reduce((n, r) => n + r.amountMinor, 0)).toBe(60_000);
    const detail = await allocation.paymentDetail(maker as never, firstPayment);
    expect(detail.applied.map((a) => [a.invoiceId, a.netMinor]).sort()).toEqual([[inv.A, 30_000], [inv.B, 10_000], [inv.E, 20_000]].sort());
    await expect(allocation.paymentDetail(parent as never, firstPayment)).rejects.toMatchObject({ status: 404 });
  });

  it("refuses a move that would not hold — and an approval that no longer does changes nothing", async () => {
    const ask = (body: { fromInvoiceId: string; toInvoiceId: string; amountMinor: number }) =>
      allocation.requestReallocation(maker as never, firstPayment, { ...body, reason: "test" });
    await expect(ask({ fromInvoiceId: inv.A, toInvoiceId: inv.C, amountMinor: 1_000 })).rejects.toMatchObject({ message: expect.stringMatching(/paid — money can only be moved onto a bill/) });
    await expect(ask({ fromInvoiceId: inv.A, toInvoiceId: inv.X, amountMinor: 1_000 })).rejects.toMatchObject({ message: expect.stringMatching(/pupil it was paid for/) });
    await expect(ask({ fromInvoiceId: inv.B, toInvoiceId: inv.E, amountMinor: 10_001 })).rejects.toMatchObject({ message: expect.stringMatching(/Only .* of this payment is on/) });
    // Asked while E had 10,000 of room; by approval a payment has taken 5,000
    // of it — E is still owed, but no longer has room. Refused, nothing moved.
    const asked = await ask({ fromInvoiceId: inv.A, toInvoiceId: inv.E, amountMinor: 10_000 });
    await fees.recordPaymentAcross(maker as never, ADA, { amountMinor: 5_000, currency: "NGN", method: "CASH", invoiceIds: [inv.E] });
    await expect(approve(asked.requestId)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/no longer holds/) });
    expect(await state("A")).toEqual({ status: "PARTIALLY_PAID", paid: 30_000 });
    expect(await state("E")).toEqual({ status: "PARTIALLY_PAID", paid: 25_000 });
    const req = (await admin.query(`SELECT state::text FROM workflow_request WHERE id = $1`, [asked.requestId])).rows[0];
    expect(req.state).toBe("PENDING_REVIEW");
    await workflow.review(checker as never, asked.requestId, "REJECT", "no longer fits");
  });

  it("cancels an invoice that holds money only with a second fee approver — into the pupil's credit", async () => {
    // A: 50,000 billed, 30,000 paid on it.
    const r = await fees.cancelInvoice(maker as never, inv.A, "billed in error");
    expect(r).toMatchObject({ pendingApproval: true, creditMinor: 30_000 });
    expect(await state("A")).toEqual({ status: "PARTIALLY_PAID", paid: 30_000 });
    const seenByFinance = await fees.getInvoice(maker as never, inv.A);
    expect(seenByFinance.pendingCancellation).toMatchObject({ amountMinor: 30_000, reason: "billed in error" });
    expect((await fees.getInvoice(parent as never, inv.A)).pendingCancellation).toBeNull();
    await expect(fees.cancelInvoice(maker as never, inv.A, "again")).rejects.toMatchObject({ message: expect.stringMatching(/already waiting/) });
    const before = await credit(ADA, "INVOICE_CANCELLED");
    if (!("requestId" in r)) throw new Error("expected a request");
    await approve(r.requestId);
    expect(await state("A")).toEqual({ status: "CANCELLED", paid: 0 });
    expect((await credit(ADA, "INVOICE_CANCELLED")) - before).toBe(30_000);
    // The payment's rows still sit on A, but A holds nothing now — so its page
    // offers nothing to move from there (the server would refuse it).
    const onA = (await allocation.paymentDetail(maker as never, firstPayment)).applied.find((x) => x.invoiceId === inv.A);
    expect(onA).toMatchObject({ netMinor: 30_000, movableMinor: 0 });
    const told = notifications.enqueueMany.mock.calls.filter((c) => ((c as unknown[])[2] as { title?: string })?.title?.includes("now credit"));
    expect(told.length).toBeGreaterThanOrEqual(1);
  });

  it("refuses at approval a cancellation whose money changed — and an empty invoice is cancelled at once", async () => {
    await invoice("F", ADA, 20_000, "2027-06-10");
    await fees.recordPaymentAcross(maker as never, ADA, { amountMinor: 5_000, currency: "NGN", method: "CASH", invoiceIds: [inv.F] });
    const r = await fees.cancelInvoice(maker as never, inv.F, "duplicate bill");
    if (!("requestId" in r)) throw new Error("expected a request");
    await fees.recordPaymentAcross(maker as never, ADA, { amountMinor: 1_000, currency: "NGN", method: "CASH", invoiceIds: [inv.F] });
    await expect(approve(r.requestId)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/changed since/) });
    expect(await state("F")).toEqual({ status: "PARTIALLY_PAID", paid: 6_000 });
    await invoice("G", ADA, 5_000, "2027-07-10");
    expect(await fees.cancelInvoice(maker as never, inv.G, "not needed")).toEqual({ cancelled: true, invoiceId: inv.G });
  });

  it("every payment's money is applied in full, and the ledger agrees with itself", async () => {
    const [x] = (
      await admin.query(
        `SELECT
           (SELECT COALESCE(SUM(CASE WHEN kind = 'REFUND' THEN -"amountMinor" ELSE "amountMinor" END),0) FROM payment WHERE "schoolId" = $1 AND status = 'POSTED')::int AS received,
           (SELECT COALESCE(SUM("amountMinor"),0) FROM payment_allocation WHERE "schoolId" = $1)::int AS applied,
           (SELECT count(*) FROM payment p WHERE p."schoolId" = $1 AND p.status = 'POSTED'
              AND COALESCE((SELECT SUM("amountMinor") FROM payment_allocation a WHERE a."paymentId" = p.id),0)
                  <> CASE WHEN p.kind = 'REFUND' THEN -p."amountMinor" ELSE p."amountMinor" END)::int AS unbalanced`,
        [S],
      )
    ).rows;
    expect(x.unbalanced).toBe(0);
    expect(x.applied).toBe(x.received);
  });
});
