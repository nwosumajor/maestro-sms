// =============================================================================
// A lost chargeback, taken off the bills (finance stage 7b)
// =============================================================================
// When the payer's bank wins, the gateway takes the money back; the ledger now
// says so in the same transaction that records the outcome. Real Postgres, real
// payments (allocated, receipted) recorded through FeesService, real refund
// requests:
//   1. a LOST dispute posts a reversal off the bill, the bill is owed again, the
//      receipt is voided, the family and finance are told what happened;
//   2. a retried webhook reverses nothing twice;
//   3. a "won" after the reversal changes nothing — the database refuses it too
//      — and finance is told to check;
//   4. money already refunded is not taken off twice: the rest is reported;
//   5. a refund of a charged-back payment is cancelled, refused at approval, and
//      cannot be asked for again;
//   6. a payment across two bills is taken off the bill it named first;
//   7. a dispute in another currency reverses nothing;
//   8. the statement says "Chargeback".
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "chargeback-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma, PrismaClient } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { WorkflowService } from "../../src/workflow/workflow.service";
import { WorkflowHooksService } from "../../src/workflow/workflow-hooks.service";
import { FeesService } from "../../src/fees/fees.service";
import { AllocationService } from "../../src/fees/allocation.service";
import { RefundService } from "../../src/fees/refund.service";
import { DisputesService } from "../../src/fees/disputes.service";
import { StatementService } from "../../src/fees/statement.service";
import { FeeOpsService } from "../../src/fees/fee-ops.service";
import type { PaystackEvent } from "../../src/payments/paystack.service";

jest.setTimeout(180_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("a lost chargeback, taken off the bills (real Postgres)", () => {
  let admin: Pool;
  let app: Pool;
  let privileged: PrismaClient;
  let fees: FeesService;
  let refunds: RefundService;
  let workflow: WorkflowService;
  let disputes: DisputesService;
  let statements: StatementService;
  let feeOps: FeeOpsService;
  const S = randomUUID();
  const BURSAR = randomUUID();
  const APPROVER = randomUUID();
  const PARENT = randomUUID();
  const ADA = randomUUID();
  const ROLE = randomUUID();
  const notifications = {
    enqueue: jest.fn(async () => ({})),
    enqueueMany: jest.fn(async () => ({ created: 0, failed: 0 })),
    notifyPermissionHolders: jest.fn(async () => 0),
  };
  const bursar = {
    schoolId: S, userId: BURSAR, roles: ["bursar"],
    permissions: ["fee.read", "fee.manage", "fee.refund.request", "fee.refund.process", "workflow.create", "workflow.read"],
  };
  const approver = { schoolId: S, userId: APPROVER, roles: ["principal"], permissions: ["fee.read", "fee.approve", "workflow.review", "workflow.read"] };
  let key = 0;
  const k = () => `cb-e2e-${S.slice(0, 8)}-${++key}`;

  /** A fresh bill, paid by card through the front door. */
  const cardPaid = async (ref: string, amount: number, total = amount) => {
    const invoice = randomUUID();
    await admin.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","issuedAt","updatedAt")
       VALUES ($1,$2,$3,$4,'ISSUED','NGN',$5,'2027-01-10'::date,$6,now(),now())`,
      [invoice, S, ADA, `CB-INV-${ref}`, total, BURSAR],
    );
    await admin.query(`INSERT INTO invoice_line_item (id,"schoolId","invoiceId",description,"amountMinor") VALUES ($1,$2,$3,'Fees',$4)`, [randomUUID(), S, invoice, total]);
    const p = (await fees.recordPayment(bursar as never, invoice, { amountMinor: amount, method: "CARD", reference: ref })) as { id: string };
    return { invoice, paymentId: p.id };
  };
  /** The gateway's resolve event, as Paystack sends it. */
  const lost = (disputeId: string, reference: string, amount: number, resolution = "merchant-accepted", currency = "NGN"): PaystackEvent => ({
    event: "charge.dispute.resolve",
    data: {
      id: disputeId, amount, currency, reference: "", status: "resolved", category: "chargeback", due_at: null, resolution,
      transaction: { reference, amount, currency, metadata: {} },
    },
  } as unknown as PaystackEvent);
  const invoiceStatus = async (id: string) => ((await admin.query(`SELECT status::text FROM invoice WHERE id = $1`, [id])).rows[0] as { status: string }).status;
  const paidOn = async (id: string) => Number(((await admin.query(`SELECT COALESCE(SUM("amountMinor"),0) AS n FROM payment_allocation WHERE "invoiceId" = $1`, [id])).rows[0] as { n: string }).n);
  const dispute = async (gid: string) => (await admin.query(`SELECT status::text, "reversalPaymentId", "reversedMinor" FROM payment_dispute WHERE "gatewayDisputeId" = $1`, [gid])).rows[0] as { status: string; reversalPaymentId: string | null; reversedMinor: number | null };

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    app = new Pool({ connectionString: APP_URL });
    privileged = new PrismaClient({ datasourceUrl: ADMIN_URL });
    await admin.query(
      `INSERT INTO school (id,name,slug,status,currency,timezone,"paymentApprovalThresholdMinor","updatedAt") VALUES ($1,'Chargebacks',$2,'ACTIVE','NGN','Africa/Lagos',100000000,now())`,
      [S, "cb-" + S.slice(0, 8)],
    );
    for (const [u, n] of [[BURSAR, "Bursar Bisi"], [APPROVER, "Principal Pat"], [PARENT, "Mrs Obi"], [ADA, "Ada Obi"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, S, `${u}@cb.test`, n]);
    }
    const student = ((await admin.query(`INSERT INTO role (id,name) VALUES (gen_random_uuid(),'student') ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name RETURNING id`)).rows[0] as { id: string }).id;
    await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, ADA, student]);
    // Finance alerts go to the finance office's ROLES — the bursar holds one.
    const bursarRole = ((await admin.query(`INSERT INTO role (id,name) VALUES (gen_random_uuid(),'bursar') ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name RETURNING id`)).rows[0] as { id: string }).id;
    await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, BURSAR, bursarRole]);
    await admin.query(`INSERT INTO parent_child (id,"schoolId","parentId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, PARENT, ADA]);
    const perm = await admin.query(`INSERT INTO permission (id,key) VALUES (gen_random_uuid(),'fee.approve') ON CONFLICT (key) DO UPDATE SET key=EXCLUDED.key RETURNING id`);
    await admin.query(`INSERT INTO role (id,name) VALUES ($1,$2)`, [ROLE, "cb-approver-" + ROLE.slice(0, 8)]);
    await admin.query(`INSERT INTO role_permission ("roleId","permissionId") VALUES ($1,$2)`, [ROLE, perm.rows[0].id]);
    await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, APPROVER, ROLE]);
    const tenant = new PrismaTenantService();
    const audit = new AuditLogService();
    const hooks = new WorkflowHooksService();
    workflow = new WorkflowService(tenant as never, hooks, notifications as never, {} as never, audit);
    const allocation = new AllocationService(tenant as never, audit, workflow, hooks, notifications as never);
    const region = { forSchool: async () => ({ currency: "NGN", timezone: "Africa/Lagos", locale: "en-NG" }) };
    fees = new FeesService(tenant as never, audit, notifications as never, { isConfigured: () => false } as never, region as never, allocation);
    refunds = new RefundService(tenant as never, audit, workflow, hooks, notifications as never, { isConfigured: () => false } as never, { client: privileged } as never);
    disputes = new DisputesService(tenant as never, audit, notifications as never, { client: privileged } as never, { getCharge: jest.fn() } as never, region as never);
    statements = new StatementService(tenant as never, audit);
    feeOps = new FeeOpsService(tenant as never, audit, notifications as never, {} as never, fees);
  });

  afterAll(async () => {
    for (const t of ["notification", "audit_log", "workflow_audit_log", "workflow_request", "payment_dispute", "refund_request", "receipt", "student_credit_entry", "payment_allocation", "payment", "invoice_line_item", "invoice", "document_sequence", "parent_child", "user_role"]) {
      await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [S]);
    }
    await admin.query(`DELETE FROM role_permission WHERE "roleId" = $1`, [ROLE]);
    await admin.query(`DELETE FROM role WHERE id = $1`, [ROLE]);
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM school WHERE id = $1`, [S]);
    await app.end();
    await admin.end();
    await privileged.$disconnect();
    await prisma.$disconnect();
  });

  const D1 = "cb-" + randomUUID();

  it("takes a lost chargeback off the bill: owed again, receipt voided, the family and finance told", async () => {
    const { invoice, paymentId } = await cardPaid("PSK-CB-1", 80_000);
    expect(await invoiceStatus(invoice)).toBe("PAID");
    notifications.enqueue.mockClear();
    notifications.enqueueMany.mockClear();
    await disputes.applyDisputeEvent(lost(D1, "PSK-CB-1", 80_000));
    expect(await dispute(D1)).toMatchObject({ status: "LOST", reversedMinor: 80_000, reversalPaymentId: expect.any(String) });
    expect(await paidOn(invoice)).toBe(0);
    expect(await invoiceStatus(invoice)).toBe("ISSUED");
    const rev = (await admin.query(`SELECT kind, status::text, method::text, reference, manual, "amountMinor" FROM payment WHERE id = (SELECT "reversalPaymentId" FROM payment_dispute WHERE "gatewayDisputeId" = $1)`, [D1])).rows[0];
    expect(rev).toEqual({ kind: "REFUND", status: "POSTED", method: "CARD", reference: `CB-${D1}`, manual: false, amountMinor: 80_000 });
    expect(((await admin.query(`SELECT status, "voidReason" FROM receipt WHERE "paymentId" = $1`, [paymentId])).rows[0] as { status: string; voidReason: string })).toEqual({
      status: "VOID", voidReason: expect.stringMatching(/Charged back/),
    });
    expect(notifications.enqueueMany).toHaveBeenCalledWith(expect.anything(), expect.arrayContaining([PARENT, ADA]), expect.objectContaining({ title: expect.stringMatching(/^A card payment was reversed by your bank — /), body: expect.stringContaining("Pupil: ") }));
    const finance = (notifications.enqueue.mock.calls as unknown as Array<[unknown, { title: string; body: string }]>).map((c) => c[1]);
    expect(finance.find((m) => /LOST/.test(m.title))?.body).toMatch(/The ledger now says so: NGN\s?800\.00 off CB-INV-PSK-CB-1, and those bills are owed again\. Receipt RCT-.* is voided\./);
    expect(finance.some((m) => /record refund/i.test(m.body))).toBe(false); // the closed door is not named
    // The bill names it a chargeback, and there is no "Refund" document to print for it.
    const parent = { schoolId: S, userId: PARENT, roles: ["parent"], permissions: ["fee.read"] };
    const row = (await fees.getInvoice(parent as never, invoice)).payments.find((x) => x.kind === "REFUND")!;
    expect(row.chargeback).toBe(true);
    await expect(feeOps.receiptPdf(parent as never, row.id)).rejects.toThrow(/This is a chargeback/);
    const original = (await fees.getInvoice(parent as never, invoice)).payments.find((x) => x.kind === "PAYMENT")!;
    expect(original.chargeback).toBe(false);
  });

  it("reverses nothing twice when the gateway retries", async () => {
    await disputes.applyDisputeEvent(lost(D1, "PSK-CB-1", 80_000));
    const n = (await admin.query(`SELECT count(*)::int AS n FROM payment WHERE reference = $1`, [`CB-${D1}`])).rows[0] as { n: number };
    expect(n.n).toBe(1);
  });

  it("does not apply a 'won' after the reversal — the database refuses it too — and tells finance to check", async () => {
    notifications.enqueue.mockClear();
    await disputes.applyDisputeEvent(lost(D1, "PSK-CB-1", 80_000, "declined"));
    expect(await dispute(D1)).toMatchObject({ status: "LOST" });
    const finance = (notifications.enqueue.mock.calls as unknown as Array<[unknown, { title: string }]>).map((c) => c[1].title);
    expect(finance).toContain("Chargeback dispute WON after the money was taken off the bills");
    const c = await app.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SELECT set_config('app.current_school_id', $1, true)`, [S]);
      await expect(c.query(`UPDATE payment_dispute SET status = 'WON' WHERE "gatewayDisputeId" = $1`, [D1])).rejects.toMatchObject({ code: "23514" });
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }
  });

  it("does not take off twice what was already refunded — the rest is reported, not invented", async () => {
    const { invoice, paymentId } = await cardPaid("PSK-CB-2", 100_000);
    const r = await refunds.request(bursar as never, paymentId, { amountMinor: 30_000, reason: "part refund", idempotencyKey: k() });
    await workflow.review(approver as never, r.requestId!, "APPROVE");
    await refunds.recordPayout(bursar as never, r.id, { method: "BANK_TRANSFER", reference: "OUT-1" });
    expect(await paidOn(invoice)).toBe(70_000);
    notifications.enqueue.mockClear();
    const D2 = "cb-" + randomUUID();
    await disputes.applyDisputeEvent(lost(D2, "PSK-CB-2", 100_000));
    expect(await dispute(D2)).toMatchObject({ reversedMinor: 70_000 });
    expect(await paidOn(invoice)).toBe(0);
    const body = (notifications.enqueue.mock.calls as unknown as Array<[unknown, { title: string; body: string }]>).map((c) => c[1]).find((m) => /LOST/.test(m.title))!.body;
    expect(body).toMatch(/NGN\s?300\.00 could not be taken off a bill \(already refunded or in credit\)/);
    // Reversed in part only (70k of a 100k payment): the receipt stands.
    expect(((await admin.query(`SELECT status FROM receipt WHERE "paymentId" = $1`, [paymentId])).rows[0] as { status: string }).status).toBe("ISSUED");
  });

  it("cancels a refund of the payment that has not gone, refuses one awaiting approval, and refuses a new one", async () => {
    const { paymentId } = await cardPaid("PSK-CB-3", 60_000);
    const approved = await refunds.request(bursar as never, paymentId, { amountMinor: 10_000, reason: "first", idempotencyKey: k() });
    await workflow.review(approver as never, approved.requestId!, "APPROVE");
    const waiting = await refunds.request(bursar as never, paymentId, { amountMinor: 10_000, reason: "second", idempotencyKey: k() });
    await disputes.applyDisputeEvent(lost("cb-" + randomUUID(), "PSK-CB-3", 60_000));
    expect(((await admin.query(`SELECT status, "cancelReason" FROM refund_request WHERE id = $1`, [approved.id])).rows[0] as { status: string; cancelReason: string })).toEqual({
      status: "CANCELLED", cancelReason: expect.stringMatching(/took the money back in a chargeback/),
    });
    await expect(workflow.review(approver as never, waiting.requestId!, "APPROVE")).rejects.toThrow(/already took this money back in a chargeback/);
    await expect(refunds.request(bursar as never, paymentId, { amountMinor: 1_000, reason: "x y z", idempotencyKey: k() })).rejects.toThrow(/already took this money back/);
    expect((await refunds.paymentRefunds(bursar as never, paymentId)).notRefundableReason).toMatch(/chargeback/);
  });

  it("takes a payment across two bills off the bill it named first, then the next", async () => {
    const A = randomUUID();
    const B = randomUUID();
    for (const [id, ref] of [[A, "CB-AC-A"], [B, "CB-AC-B"]]) {
      await admin.query(
        `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","issuedAt","updatedAt")
         VALUES ($1,$2,$3,$4,'ISSUED','NGN',40000,'2026-01-01'::date,$5,now(),now())`,
        [id, S, ADA, ref, BURSAR],
      );
    }
    const across = await fees.recordPaymentAcross(bursar as never, ADA, { amountMinor: 80_000, currency: "NGN", method: "CARD", reference: "PSK-CB-AC", invoiceIds: [A, B] });
    const named = ((await admin.query(`SELECT "invoiceId" FROM payment WHERE id = $1`, [across.paymentId])).rows[0] as { invoiceId: string }).invoiceId;
    const other = named === A ? B : A;
    await disputes.applyDisputeEvent(lost("cb-" + randomUUID(), "PSK-CB-AC", 50_000));
    expect(await paidOn(named)).toBe(0);
    expect(await paidOn(other)).toBe(30_000);
  });

  it("reverses nothing for a dispute in another currency — there is no FX rate", async () => {
    const { invoice } = await cardPaid("PSK-CB-USD", 20_000);
    const D = "cb-" + randomUUID();
    await disputes.applyDisputeEvent(lost(D, "PSK-CB-USD", 20_000, "merchant-accepted", "USD"));
    expect(await dispute(D)).toMatchObject({ status: "LOST", reversalPaymentId: null });
    expect(await paidOn(invoice)).toBe(20_000);
  });

  it("reads as a chargeback on the pupil's statement", async () => {
    const st = await statements.statement(bursar as never, ADA, { from: "2020-01-01" });
    const lines = st.currencies.find((c) => c.currency === "NGN")!.lines;
    expect(lines.filter((l) => l.kind === "CHARGEBACK").map((l) => l.description)).toContain("Chargeback — your bank returned this card payment");
  });
});
