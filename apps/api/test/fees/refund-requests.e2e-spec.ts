// =============================================================================
// Refund requests (finance stage 7a)
// =============================================================================
// Money going back to a family is a request on the PAYMENT it returns: held as
// a reservation while it waits, decided by a different fee approver, written
// to the ledger only when it is paid out. Real engine, real Postgres:
//   1. what may be refunded is the payment's money on the invoice, less open
//      requests, less what paid for non-refundable charges — and a second
//      request cannot take what the first holds;
//   2. one form submitted twice is one request;
//   3. the approver must not be the requester, and approving RE-CHECKS the
//      money as it is now;
//   4. nothing moves until the payout; the payout writes a POSTED REFUND,
//      allocated, and the invoice's status follows;
//   5. a payment refunded in FULL has its receipt voided; in part, it stands;
//   6. money moved to credit is not refunded here, and a payment across two
//      bills must say which;
//   7. rejecting or cancelling releases what was held; a request awaiting a
//      decision cannot be cancelled around the approver;
//   8. the queue is oldest first and counted; a parent gets 404;
//   9. the database refuses an edit of the money and an illegal transition;
//  10. the old door — a REFUND typed against an invoice — is closed.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "refund-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma, PrismaClient } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { WorkflowService } from "../../src/workflow/workflow.service";
import { WorkflowHooksService } from "../../src/workflow/workflow-hooks.service";
import { FeesService } from "../../src/fees/fees.service";
import { AllocationService } from "../../src/fees/allocation.service";
import { RefundService, refundAttemptNote } from "../../src/fees/refund.service";
import { PaymentPlansService } from "../../src/fees/payment-plans.service";

jest.setTimeout(180_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("refund requests (real Postgres)", () => {
  let admin: Pool;
  let app: Pool;
  let fees: FeesService;
  let refunds: RefundService;
  let workflow: WorkflowService;
  let allocation: AllocationService;
  let plans: PaymentPlansService;
  const S = randomUUID();
  const BURSAR = randomUUID();
  const APPROVER = randomUUID();
  const PARENT = randomUUID();
  const ADA = randomUUID();
  const INV = randomUUID();
  const INV_NR = randomUUID();
  const INV_X1 = randomUUID();
  const INV_X2 = randomUUID();
  const ROLE = randomUUID();
  const notifications = {
    enqueue: jest.fn(async () => ({})),
    enqueueMany: jest.fn(async () => ({ created: 0, failed: 0 })),
    notifyPermissionHolders: jest.fn(async () => 0),
  };
  const bursar = {
    schoolId: S, userId: BURSAR, roles: ["bursar"],
    permissions: ["fee.read", "fee.manage", "fee.refund.request", "fee.refund.process", "workflow.create", "workflow.read", "workflow.review", "fee.approve"],
  };
  const approver = { schoolId: S, userId: APPROVER, roles: ["principal"], permissions: ["fee.read", "fee.approve", "workflow.review", "workflow.read"] };
  const parent = { schoolId: S, userId: PARENT, roles: ["parent"], permissions: ["fee.read"] };
  /**
   * The card provider, modelled on its CONTRACT: verify answers only for a
   * charge it really took (and says whose); a refund it accepts exists and can
   * be fetched and found by the note we sent; "no answer" may or may not have
   * created one — the case that matters.
   */
  const charges = new Map<string, { invoiceId: string; schoolId: string; amountMinor: number }>();
  const providerRefunds = new Map<string, { status: string; amountMinor: number; note: string }>();
  let script: "PENDING" | "PROCESSED_AT_ONCE" | "REJECTED" | "LOST_BUT_TAKEN" | "LOST_NEVER_ARRIVED" = "PENDING";
  let nextId = 900;
  const paystack = {
    isConfigured: () => true,
    verifyTransaction: jest.fn(async (ref: string) => {
      const c = charges.get(ref);
      return c ? { status: "success", amountMinor: c.amountMinor, currency: "NGN", metadata: { kind: "invoice", invoiceId: c.invoiceId, schoolId: c.schoolId } } : null;
    }),
    createRefund: jest.fn(async (input: { transactionReference: string; amountMinor: number; merchantNote: string }) => {
      const take = (status: string) => {
        const id = String(++nextId);
        providerRefunds.set(id, { status, amountMinor: input.amountMinor, note: input.merchantNote });
        return id;
      };
      switch (script) {
        case "PENDING":
          return { outcome: "ACCEPTED" as const, refundId: take("pending"), status: "pending" };
        case "PROCESSED_AT_ONCE":
          return { outcome: "ACCEPTED" as const, refundId: take("processed"), status: "processed" };
        case "REJECTED":
          return { outcome: "REJECTED" as const, error: "Transaction has been fully reversed" };
        case "LOST_BUT_TAKEN":
          take("processing");
          return { outcome: "UNKNOWN" as const, error: "timeout" };
        case "LOST_NEVER_ARRIVED":
          return { outcome: "UNKNOWN" as const, error: "timeout" };
      }
    }),
    fetchRefund: jest.fn(async (id: string) => {
      const r = providerRefunds.get(id);
      return r ? { status: r.status, amountMinor: r.amountMinor } : null;
    }),
    findRefundByNote: jest.fn(async ({ merchantNote }: { merchantNote: string }) => {
      for (const [id, r] of providerRefunds) if (r.note === merchantNote) return { refundId: id, status: r.status, amountMinor: r.amountMinor };
      return "NONE" as const;
    }),
  };
  let privileged: PrismaClient;
  let key = 0;
  const k = () => `refund-e2e-${S.slice(0, 8)}-${++key}`;
  const approve = (requestId: string) => workflow.review(approver as never, requestId, "APPROVE");
  const reject = (requestId: string) => workflow.review(approver as never, requestId, "REJECT");
  const pay = async (invoice: string, amount: number, reference: string) =>
    (await fees.recordPayment(bursar as never, invoice, { amountMinor: amount, method: "BANK_TRANSFER", reference })) as { id: string; status: string };

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    app = new Pool({ connectionString: APP_URL });
    await admin.query(
      `INSERT INTO school (id,name,slug,status,currency,"paymentApprovalThresholdMinor","updatedAt") VALUES ($1,'Refunds',$2,'ACTIVE','NGN',100000000,now())`,
      [S, "rf-" + S.slice(0, 8)],
    );
    for (const [u, n] of [[BURSAR, "Bursar Bisi"], [APPROVER, "Principal Pat"], [PARENT, "Mrs Obi"], [ADA, "Ada Obi"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, S, `${u}@rf.test`, n]);
    }
    const student = ((await admin.query(`INSERT INTO role (id,name) VALUES (gen_random_uuid(),'student') ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name RETURNING id`)).rows[0] as { id: string }).id;
    await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, ADA, student]);
    await admin.query(`INSERT INTO parent_child (id,"schoolId","parentId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, PARENT, ADA]);
    // A second fee approver must exist in the school (hasSecondApprover reads roles).
    const perm = await admin.query(`INSERT INTO permission (id,key) VALUES (gen_random_uuid(),'fee.approve') ON CONFLICT (key) DO UPDATE SET key=EXCLUDED.key RETURNING id`);
    await admin.query(`INSERT INTO role (id,name) VALUES ($1,$2)`, [ROLE, "rf-approver-" + ROLE.slice(0, 8)]);
    await admin.query(`INSERT INTO role_permission ("roleId","permissionId") VALUES ($1,$2)`, [ROLE, perm.rows[0].id]);
    await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, APPROVER, ROLE]);
    const inv = (id: string, ref: string, total: number) =>
      admin.query(
        `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","issuedAt","updatedAt")
         VALUES ($1,$2,$3,$4,'ISSUED','NGN',$5,'2027-01-10'::date,$6,now(),now())`,
        [id, S, ADA, ref, total, BURSAR],
      );
    const line = (invoice: string, desc: string, amount: number, refundable = true) =>
      admin.query(`INSERT INTO invoice_line_item (id,"schoolId","invoiceId",description,"amountMinor",refundable) VALUES ($1,$2,$3,$4,$5,$6)`, [randomUUID(), S, invoice, desc, amount, refundable]);
    await inv(INV, "RF-1", 500_000);
    await line(INV, "Tuition", 500_000);
    await inv(INV_NR, "RF-NR", 300_000);
    await line(INV_NR, "Tuition", 200_000);
    await line(INV_NR, "Admission form (non-refundable)", 100_000, false);
    await inv(INV_X1, "RF-X1", 100_000);
    await line(INV_X1, "Trip", 100_000);
    await inv(INV_X2, "RF-X2", 100_000);
    await line(INV_X2, "Books", 100_000);
    const tenant = new PrismaTenantService();
    const audit = new AuditLogService();
    const hooks = new WorkflowHooksService();
    workflow = new WorkflowService(tenant as never, hooks, notifications as never, {} as never, audit);
    allocation = new AllocationService(tenant as never, audit, workflow, hooks, notifications as never);
    privileged = new PrismaClient({ datasourceUrl: ADMIN_URL });
    const region = { forSchool: async () => ({ currency: "NGN", timezone: "Africa/Lagos", locale: "en-NG" }) } as never;
    fees = new FeesService(tenant as never, audit, notifications as never, { isConfigured: () => false } as never, region, allocation);
    refunds = new RefundService(tenant as never, audit, workflow, hooks, notifications as never, paystack as never, { client: privileged } as never);
    plans = new PaymentPlansService(tenant as never, audit, notifications as never, paystack as never, region);
  });

  afterAll(async () => {
    for (const t of ["notification", "audit_log", "workflow_audit_log", "workflow_request", "refund_request", "receipt", "student_credit_entry", "payment_allocation", "payment", "invoice_line_item", "invoice", "document_sequence", "parent_child", "user_role"]) {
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

  const status = async (id: string) => ((await admin.query(`SELECT status FROM refund_request WHERE id = $1`, [id])).rows[0] as { status: string }).status;
  const paidOn = async (invoice: string) =>
    Number(((await admin.query(`SELECT COALESCE(SUM("amountMinor"),0) AS n FROM payment_allocation WHERE "invoiceId" = $1`, [invoice])).rows[0] as { n: string }).n);

  it("holds what a request asks for, so a second request cannot take it too — and one form sent twice is one request", async () => {
    const p1 = await pay(INV, 200_000, "RF-PAY-1");
    expect((await refunds.paymentRefunds(bursar as never, p1.id)).totalRefundableMinor).toBe(200_000);
    const key1 = k();
    const a = await refunds.request(bursar as never, p1.id, { amountMinor: 150_000, reason: "Overcharged for the term", idempotencyKey: key1 });
    expect(a.number).toMatch(/^RFD-\d{4}-\d{6}$/);
    // The same form again: the same request, not a second one.
    const again = await refunds.request(bursar as never, p1.id, { amountMinor: 150_000, reason: "Overcharged for the term", idempotencyKey: key1 });
    expect(again.id).toBe(a.id);
    expect((await refunds.paymentRefunds(bursar as never, p1.id)).totalRefundableMinor).toBe(50_000);
    await expect(refunds.request(bursar as never, p1.id, { amountMinor: 100_000, reason: "second", idempotencyKey: k() })).rejects.toThrow(
      /At most NGN\s?500\.00 .* already been refunded or requested/,
    );
    // Nothing has moved: a request is only a request.
    expect(await paidOn(INV)).toBe(200_000);
    expect(await status(a.id)).toBe("REQUESTED");
  });

  it("refuses a key reused for another payment", async () => {
    const p2 = await pay(INV, 10_000, "RF-PAY-KEY");
    const used = (await admin.query(`SELECT "idempotencyKey" FROM refund_request WHERE "schoolId" = $1 LIMIT 1`, [S])).rows[0] as { idempotencyKey: string };
    await expect(refunds.request(bursar as never, p2.id, { amountMinor: 1_000, reason: "x y z", idempotencyKey: used.idempotencyKey })).rejects.toMatchObject({ status: 409 });
  });

  it("is decided by somebody else; nothing moves until the payout, which writes the ledger and voids nothing on a partial refund", async () => {
    const p = await pay(INV, 100_000, "RF-PAY-2");
    const r = await refunds.request(bursar as never, p.id, { amountMinor: 40_000, reason: "Left mid-term", destination: "Transfer to GTBank 0123456789", idempotencyKey: k() });
    const row = (await admin.query(`SELECT "maskedDestination" FROM refund_request WHERE id = $1`, [r.id])).rows[0] as { maskedDestination: string };
    expect(row.maskedDestination).toBe("Transfer to GTBank ****6789");
    await expect(workflow.review(bursar as never, r.requestId!, "APPROVE")).rejects.toBeTruthy(); // not the asker
    await expect(refunds.recordPayout(bursar as never, r.id, { method: "BANK_TRANSFER", reference: "TRF-OUT-1" })).rejects.toThrow(/not been approved/);
    const before = await paidOn(INV);
    await approve(r.requestId!);
    expect(await status(r.id)).toBe("APPROVED");
    expect(await paidOn(INV)).toBe(before);
    // The family sees it on the bill, not only in a notification.
    expect((await fees.getInvoice(parent as never, INV)).refundsInProgress).toEqual([{ number: r.number, amountMinor: 40_000, status: "APPROVED" }]);
    // A payout reference already used by a payment is accepted — it is not money received.
    const done = await refunds.recordPayout(bursar as never, r.id, { method: "BANK_TRANSFER", reference: "RF-PAY-1" });
    expect(done).toMatchObject({ status: "PROCESSED", payoutReference: "RF-PAY-1", processedByName: "Bursar Bisi", decidedByName: "Principal Pat" });
    expect(await paidOn(INV)).toBe(before - 40_000);
    expect((await fees.getInvoice(parent as never, INV)).refundsInProgress).toEqual([]);
    const ledger = (await admin.query(`SELECT kind, status::text, "amountMinor", manual, reference FROM payment WHERE id = (SELECT "refundPaymentId" FROM refund_request WHERE id = $1)`, [r.id])).rows[0];
    expect(ledger).toEqual({ kind: "REFUND", status: "POSTED", amountMinor: 40_000, manual: true, reference: r.number });
    const receipt = (await admin.query(`SELECT status FROM receipt WHERE "paymentId" = $1`, [p.id])).rows[0] as { status: string };
    expect(receipt.status).toBe("ISSUED"); // partial: the receipt still stands
    expect(notifications.enqueueMany).toHaveBeenCalledWith(expect.anything(), expect.arrayContaining([PARENT, ADA]), expect.objectContaining({ type: "REFUND_UPDATE", title: expect.stringMatching(/sent/) }));
    await expect(refunds.recordPayout(bursar as never, r.id, { method: "BANK_TRANSFER", reference: "again" })).rejects.toThrow(/processed/);
  });

  it("voids the receipt of a payment refunded in full, and the invoice's status follows the money", async () => {
    const p = await pay(INV_X1, 100_000, "RF-FULL");
    expect(((await admin.query(`SELECT status::text FROM invoice WHERE id = $1`, [INV_X1])).rows[0] as { status: string }).status).toBe("PAID");
    const r = await refunds.request(bursar as never, p.id, { amountMinor: 100_000, reason: "Trip cancelled", idempotencyKey: k() });
    await approve(r.requestId!);
    await refunds.recordPayout(bursar as never, r.id, { method: "CASH", reference: "VOUCHER-9" });
    const receipt = (await admin.query(`SELECT status, "voidReason" FROM receipt WHERE "paymentId" = $1`, [p.id])).rows[0] as { status: string; voidReason: string };
    expect(receipt).toEqual({ status: "VOID", voidReason: expect.stringMatching(/Refunded in full \(RFD-/) });
    expect(((await admin.query(`SELECT status::text FROM invoice WHERE id = $1`, [INV_X1])).rows[0] as { status: string }).status).toBe("ISSUED");
  });

  it("re-checks at approval: money that moved while the request waited is not refunded twice", async () => {
    const p = await pay(INV_X2, 60_000, "RF-RACE");
    const first = await refunds.request(bursar as never, p.id, { amountMinor: 60_000, reason: "first", idempotencyKey: k() });
    // While it waits, the approver rejects nothing — but the money is moved:
    // simulate another refund already taken off the invoice (pre-7a, posted).
    // ONE statement, so the payment and its allocation commit together (the
    // deferred trigger refuses a posted payment that is not fully allocated).
    await admin.query(
      `WITH p AS (
         INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,kind,status,"recordedById","paidAt")
         VALUES ($1,$2,$3,30000,'CASH','REFUND','POSTED',$4,now()) RETURNING id)
       INSERT INTO payment_allocation (id,"schoolId","paymentId","invoiceId","amountMinor","allocatedById")
       SELECT gen_random_uuid(), $2, p.id, $3, -30000, $4 FROM p`,
      [randomUUID(), S, INV_X2, BURSAR],
    );
    await expect(approve(first.requestId!)).rejects.toThrow(/at most NGN\s?300\.00 now/);
    expect(await status(first.id)).toBe("REQUESTED");
    // The way out the message names: reject, and the hold is released.
    await reject(first.requestId!);
    expect(await status(first.id)).toBe("REJECTED");
    expect((await refunds.paymentRefunds(bursar as never, p.id)).totalRefundableMinor).toBe(30_000);
  });

  it("counts non-refundable charges as paid first and says so", async () => {
    const p = await pay(INV_NR, 150_000, "RF-NR-PAY");
    const view = await refunds.paymentRefunds(bursar as never, p.id);
    expect(view.parts).toEqual([expect.objectContaining({ invoiceReference: "RF-NR", refundableMinor: 50_000, limitedBy: "NON_REFUNDABLE" })]);
    await expect(refunds.request(bursar as never, p.id, { amountMinor: 60_000, reason: "x y z", idempotencyKey: k() })).rejects.toThrow(/non-refundable charges are counted as paid first/);
  });

  it("does not refund money moved to credit, and makes a payment across two bills say which", async () => {
    // Fresh bills, so the across-payment spreads over two and leaves an excess.
    const A = randomUUID();
    const B = randomUUID();
    for (const [id, ref] of [[A, "RF-AC-A"], [B, "RF-AC-B"]]) {
      await admin.query(
        `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","issuedAt","updatedAt")
         VALUES ($1,$2,$3,$4,'ISSUED','NGN',20000,'2026-01-01'::date,$5,now(),now())`,
        [id, S, ADA, ref, BURSAR],
      );
    }
    const posted = await fees.recordPaymentAcross(bursar as never, ADA, {
      amountMinor: 1_000_000, currency: "NGN", method: "BANK_TRANSFER", reference: "RF-ACROSS", invoiceIds: [A, B], excessToCredit: true,
    });
    const across = { id: posted.paymentId };
    const view = await refunds.paymentRefunds(bursar as never, across.id);
    expect(view.parts.map((x) => [x.invoiceReference, x.refundableMinor])).toEqual([["RF-AC-A", 20_000], ["RF-AC-B", 20_000]]);
    expect(view.inCreditMinor).toBe(960_000);
    await expect(refunds.request(bursar as never, across.id, { amountMinor: 1_000, reason: "x y z", idempotencyKey: k() })).rejects.toThrow(/say which invoice/);
    const r = await refunds.request(bursar as never, across.id, { invoiceId: B, amountMinor: 20_000, reason: "Books returned", idempotencyKey: k() });
    expect((await admin.query(`SELECT "invoiceId" FROM refund_request WHERE id = $1`, [r.id])).rows[0]).toEqual({ invoiceId: B });
  });

  it("cancels an approved refund, which releases the hold — but not one still awaiting a decision", async () => {
    const p = await pay(INV, 50_000, "RF-CANCEL");
    const r = await refunds.request(bursar as never, p.id, { amountMinor: 50_000, reason: "x y z", idempotencyKey: k() });
    await expect(refunds.cancel(bursar as never, r.id, { reason: "changed mind" })).rejects.toThrow(/the fee approver rejects it/);
    await approve(r.requestId!);
    expect((await refunds.paymentRefunds(bursar as never, p.id)).totalRefundableMinor).toBe(0);
    await expect(refunds.cancel(bursar as never, r.id, { reason: "family asked for credit instead" })).resolves.toMatchObject({ status: "CANCELLED", cancelReason: "family asked for credit instead" });
    expect((await refunds.paymentRefunds(bursar as never, p.id)).totalRefundableMinor).toBe(50_000);
  });

  it("lists the queue oldest first with counts; a parent gets 404 everywhere", async () => {
    const q = await refunds.queue(bursar as never, { status: "REQUESTED" });
    const times = q.items.map((i) => new Date(i.requestedAt).getTime());
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(q.total).toBe(q.counts.REQUESTED);
    expect(q.counts.PROCESSED).toBe(2); // the cash payouts above — this test runs before the card ones
    const any = (await admin.query(`SELECT id, "paymentId" FROM refund_request WHERE "schoolId" = $1 LIMIT 1`, [S])).rows[0] as { id: string; paymentId: string };
    await expect(refunds.paymentRefunds(parent as never, any.paymentId)).rejects.toMatchObject({ status: 404 });
    await expect(refunds.queue(parent as never, {})).rejects.toMatchObject({ status: 404 });
    await expect(refunds.request(parent as never, any.paymentId, { amountMinor: 1, reason: "x y z", idempotencyKey: k() })).rejects.toMatchObject({ status: 404 });
  });

  // --- back to the card -------------------------------------------------------

  /** A fresh bill paid by card, with the provider holding the charge. */
  const cardPaid = async (ref: string, amount = 50_000) => {
    const invoice = randomUUID();
    await admin.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","issuedAt","updatedAt")
       VALUES ($1,$2,$3,$4,'ISSUED','NGN',$5,'2027-01-10'::date,$6,now(),now())`,
      [invoice, S, ADA, `RF-${ref}`, amount, BURSAR],
    );
    const p = (await fees.recordPayment(bursar as never, invoice, { amountMinor: amount, method: "CARD", reference: ref })) as { id: string };
    charges.set(ref, { invoiceId: invoice, schoolId: S, amountMinor: amount });
    return { invoice, paymentId: p.id };
  };
  const approvedCardRefund = async (paymentId: string, amount: number) => {
    const r = await refunds.request(bursar as never, paymentId, { amountMinor: amount, reason: "Card refund", destinationType: "ORIGINAL_METHOD", idempotencyKey: k() });
    await approve(r.requestId!);
    return r;
  };
  const backdate = (id: string, minutes: number) =>
    admin.query(`UPDATE refund_request SET "processingStartedAt" = now() - ($2 || ' minutes')::interval WHERE id = $1`, [id, String(minutes)]);
  const ledgerOf = async (id: string) =>
    (await admin.query(`SELECT p.method::text, p.manual, p."amountMinor" FROM refund_request r JOIN payment p ON p.id = r."refundPaymentId" WHERE r.id = $1`, [id])).rows[0];

  it("will not send a card refund the provider does not vouch for — another school's charge, or a reference typed at the desk (F22)", async () => {
    const { paymentId } = await cardPaid("PSK-TYPED");
    charges.delete("PSK-TYPED"); // the provider never took it
    await expect(refunds.request(bursar as never, paymentId, { amountMinor: 1_000, reason: "x y z", destinationType: "ORIGINAL_METHOD", idempotencyKey: k() })).rejects.toThrow(
      /does not confirm that charge PSK-TYPED was this invoice's, at this school/,
    );
    const other = await cardPaid("PSK-ELSEWHERE");
    charges.set("PSK-ELSEWHERE", { invoiceId: other.invoice, schoolId: randomUUID(), amountMinor: 50_000 });
    await expect(refunds.request(bursar as never, other.paymentId, { amountMinor: 1_000, reason: "x y z", destinationType: "ORIGINAL_METHOD", idempotencyKey: k() })).rejects.toThrow(/does not confirm/);
    // Cash is never refunded "to the card".
    const cash = await pay(INV, 5_000, "RF-CASH-CARD");
    await expect(refunds.request(bursar as never, cash.id, { amountMinor: 1_000, reason: "x y z", destinationType: "ORIGINAL_METHOD", idempotencyKey: k() })).rejects.toThrow(/Only a card payment goes back to a card/);
  });

  it("sends to the card, stays PROCESSING while the provider works, and posts ONCE when it says processed", async () => {
    const { invoice, paymentId } = await cardPaid("PSK-OK");
    const r = await approvedCardRefund(paymentId, 20_000);
    await expect(refunds.recordPayout(bursar as never, r.id, { method: "CASH", reference: "x1" })).rejects.toThrow(/goes back through the payment provider/);
    script = "PENDING";
    const sent = await refunds.send(bursar as never, r.id);
    expect(sent.status).toBe("PROCESSING");
    expect(paystack.createRefund).toHaveBeenLastCalledWith(expect.objectContaining({ transactionReference: "PSK-OK", amountMinor: 20_000, merchantNote: refundAttemptNote(r.number, r.id, 1) }));
    expect(await paidOn(invoice)).toBe(50_000); // nothing has left yet
    await expect(refunds.send(bursar as never, r.id)).rejects.toThrow(/already been sent .* Do not pay it by hand/);
    // Days later the provider settles it; the check posts it.
    const row = (await admin.query(`SELECT "providerRefundId" FROM refund_request WHERE id = $1`, [r.id])).rows[0] as { providerRefundId: string };
    providerRefunds.get(row.providerRefundId)!.status = "processed";
    await expect(refunds.check(bursar as never, r.id)).resolves.toMatchObject({ status: "PROCESSED" });
    expect(await ledgerOf(r.id)).toEqual({ method: "CARD", manual: false, amountMinor: 20_000 });
    expect(await paidOn(invoice)).toBe(30_000);
    // Asked again — by a check or the sweep — nothing is posted twice.
    await expect(refunds.check(bursar as never, r.id)).rejects.toThrow(/nothing waiting on the card provider/);
    expect(Number(((await admin.query(`SELECT count(*) AS n FROM payment WHERE "invoiceId" = $1 AND kind = 'REFUND'`, [invoice])).rows[0] as { n: string }).n)).toBe(1);
  });

  it("does not call an answer that never arrived a failure: the sweep finds the refund by our number and posts it", async () => {
    const { invoice, paymentId } = await cardPaid("PSK-LOST");
    const r = await approvedCardRefund(paymentId, 50_000);
    script = "LOST_BUT_TAKEN";
    const sent = await refunds.send(bursar as never, r.id);
    expect(sent).toMatchObject({ status: "PROCESSING", failureReason: null });
    // The provider settles the refund it DID receive.
    for (const v of providerRefunds.values()) if (v.note === refundAttemptNote(r.number, r.id, 1)) v.status = "processed";
    await backdate(r.id, 5);
    const run = await refunds.recoverProcessing("MANUAL");
    expect(run).toMatchObject({ processed: 1, failed: 0 });
    expect(await status(r.id)).toBe("PROCESSED");
    expect(await paidOn(invoice)).toBe(0);
    // Refunded in full: the receipt goes.
    expect(((await admin.query(`SELECT status FROM receipt WHERE "paymentId" = $1`, [paymentId])).rows[0] as { status: string }).status).toBe("VOID");
  });

  it("fails a lost attempt only once the provider has had time to show it and has no record — and it can then be sent again", async () => {
    const { paymentId } = await cardPaid("PSK-NEVER");
    const r = await approvedCardRefund(paymentId, 10_000);
    script = "LOST_NEVER_ARRIVED";
    await refunds.send(bursar as never, r.id);
    await backdate(r.id, 10);
    await refunds.recoverProcessing("MANUAL");
    expect(await status(r.id)).toBe("PROCESSING"); // ten minutes: too soon to say
    await backdate(r.id, 45);
    await refunds.recoverProcessing("MANUAL");
    expect(await status(r.id)).toBe("FAILED");
    expect(((await admin.query(`SELECT "failureReason" FROM refund_request WHERE id = $1`, [r.id])).rows[0] as { failureReason: string }).failureReason).toMatch(/no record of this refund — nothing was refunded/);
    script = "PROCESSED_AT_ONCE";
    await expect(refunds.send(bursar as never, r.id)).resolves.toMatchObject({ status: "PROCESSED" });
  });

  it("fails at once on a definite NO from the provider, and the hold is released only by cancelling", async () => {
    const { paymentId } = await cardPaid("PSK-NO");
    const r = await approvedCardRefund(paymentId, 30_000);
    script = "REJECTED";
    await expect(refunds.send(bursar as never, r.id)).resolves.toMatchObject({ status: "FAILED", failureReason: expect.stringMatching(/refused it — Transaction has been fully reversed/) });
    expect((await refunds.paymentRefunds(bursar as never, paymentId)).totalRefundableMinor).toBe(20_000);
    await refunds.cancel(bursar as never, r.id, { reason: "provider will not take it" });
    expect((await refunds.paymentRefunds(bursar as never, paymentId)).totalRefundableMinor).toBe(50_000);
  });

  // --- the security review (DoD #20) -----------------------------------------

  it("adopts only THIS attempt's refund — never another school's with the same number, nor our own earlier attempt", async () => {
    const { invoice, paymentId } = await cardPaid("PSK-SAMENUM");
    const r = await approvedCardRefund(paymentId, 20_000);
    // Every school numbers from its own sequence and all of them share the one
    // platform account, so another school's refund can carry our number — and
    // theirs went through.
    providerRefunds.set("elsewhere-1", { status: "processed", amountMinor: 20_000, note: r.number });
    // Our first attempt is refused outright; the provider keeps a FAILED record of it.
    script = "REJECTED";
    await expect(refunds.send(bursar as never, r.id)).resolves.toMatchObject({ status: "FAILED" });
    providerRefunds.set("ours-attempt-1", { status: "failed", amountMinor: 20_000, note: refundAttemptNote(r.number, r.id, 1) });
    // The second attempt is taken, but its answer is lost.
    script = "LOST_BUT_TAKEN";
    await refunds.send(bursar as never, r.id);
    expect(paystack.createRefund).toHaveBeenLastCalledWith(expect.objectContaining({ merchantNote: refundAttemptNote(r.number, r.id, 2) }));
    await backdate(r.id, 5);
    await refunds.recoverProcessing("MANUAL");
    // Neither the other school's processed refund (would post ours as paid back)
    // nor our failed first attempt (would fail the live one, to be sent a third time).
    expect(await status(r.id)).toBe("PROCESSING");
    expect(await paidOn(invoice)).toBe(50_000);
    for (const v of providerRefunds.values()) if (v.note === refundAttemptNote(r.number, r.id, 2)) v.status = "processed";
    await refunds.recoverProcessing("MANUAL");
    expect(await status(r.id)).toBe("PROCESSED");
    expect(await paidOn(invoice)).toBe(30_000);
  });

  it("does not adopt a refund carrying our note for a different amount — it stays PROCESSING, never FAILED", async () => {
    const { invoice, paymentId } = await cardPaid("PSK-AMOUNT");
    const r = await approvedCardRefund(paymentId, 10_000);
    script = "LOST_NEVER_ARRIVED";
    await refunds.send(bursar as never, r.id);
    providerRefunds.set("odd-amount-1", { status: "processed", amountMinor: 49_000, note: refundAttemptNote(r.number, r.id, 1) });
    await backdate(r.id, 45);
    await refunds.recoverProcessing("MANUAL");
    expect(await status(r.id)).toBe("PROCESSING");
    expect(await paidOn(invoice)).toBe(50_000);
  });

  it("will not move, cancel into credit, or move as overpayment money an open refund already holds", async () => {
    const { invoice, paymentId } = await cardPaid("PSK-HELD");
    const r = await approvedCardRefund(paymentId, 50_000);
    script = "PENDING";
    await expect(refunds.send(bursar as never, r.id)).resolves.toMatchObject({ status: "PROCESSING" }); // at the provider
    const other = randomUUID();
    await admin.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","issuedAt","updatedAt")
       VALUES ($1,$2,$3,'RF-HELD-TO','ISSUED','NGN',50000,'2027-01-10'::date,$4,now(),now())`,
      [other, S, ADA, BURSAR],
    );
    await expect(
      allocation.requestReallocation(bursar as never, paymentId, { fromInvoiceId: invoice, toInvoiceId: other, amountMinor: 10_000, reason: "wrong bill" }),
    ).rejects.toThrow(new RegExp(`held for a refund that has not gone yet \\(${r.number}\\)`));
    expect((await allocation.paymentDetail(bursar as never, paymentId)).applied).toEqual([expect.objectContaining({ invoiceId: invoice, movableMinor: 0 })]);
    await expect(allocation.requestCancelToCredit(bursar as never, invoice, "Pupil left")).rejects.toThrow(
      new RegExp(`refund of money on this invoice has not gone yet \\(${r.number}\\)`),
    );
    // Overpaid by a reduced total, with the excess already promised back.
    const over = randomUUID();
    await admin.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","issuedAt","updatedAt")
       VALUES ($1,$2,$3,'RF-OVER','ISSUED','NGN',50000,'2027-01-10'::date,$4,now(),now())`,
      [over, S, ADA, BURSAR],
    );
    const cash = await pay(over, 50_000, "RF-OVER-CASH");
    await admin.query(`UPDATE invoice SET "totalMinor" = 20000 WHERE id = $1`, [over]);
    const back = await refunds.request(bursar as never, cash.id, { amountMinor: 30_000, reason: "Fee reduced", idempotencyKey: k() });
    await approve(back.requestId!);
    await expect(plans.moveOverpaymentToCredit(bursar as never, over)).rejects.toThrow(/held for a refund that has not gone yet/);
    // The refund goes; the provider's settlement posts once and nothing else moved.
    const row = (await admin.query(`SELECT "providerRefundId" FROM refund_request WHERE id = $1`, [r.id])).rows[0] as { providerRefundId: string };
    providerRefunds.get(row.providerRefundId)!.status = "processed";
    await refunds.check(bursar as never, r.id);
    expect(await paidOn(invoice)).toBe(0);
    expect(await paidOn(other)).toBe(0);
  });

  it("does not let one payment be refunded twice out of other money on the same bill", async () => {
    const bill = randomUUID();
    await admin.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","issuedAt","updatedAt")
       VALUES ($1,$2,$3,'RF-TWICE','ISSUED','NGN',200000,'2027-01-10'::date,$4,now(),now())`,
      [bill, S, ADA, BURSAR],
    );
    const a = await pay(bill, 100_000, "RF-TWICE-A");
    await pay(bill, 100_000, "RF-TWICE-B");
    const first = await refunds.request(bursar as never, a.id, { amountMinor: 100_000, reason: "Left mid-term", idempotencyKey: k() });
    await approve(first.requestId!);
    await refunds.recordPayout(bursar as never, first.id, { method: "BANK_TRANSFER", reference: "RF-TWICE-OUT" });
    // Its refund is booked under the refund's own payment, so A's allocations
    // never fell; the bound must still remember A has been paid back.
    expect((await refunds.paymentRefunds(bursar as never, a.id)).totalRefundableMinor).toBe(0);
    await expect(refunds.request(bursar as never, a.id, { amountMinor: 100_000, reason: "Again", idempotencyKey: k() })).rejects.toThrow(
      /At most .*0\.00 of this payment can be refunded off RF-TWICE — that is what this payment still has on the invoice, less what has already been refunded or requested from it/,
    );
    expect(await paidOn(bill)).toBe(100_000);
  });

  it("refuses, at the database, an edit of the money, a reopened refund, and a delete", async () => {
    const done = (await admin.query(`SELECT id FROM refund_request WHERE "schoolId" = $1 AND status = 'PROCESSED' LIMIT 1`, [S])).rows[0] as { id: string };
    const c = await app.connect();
    try {
      for (const [sql, code] of [
        [`UPDATE refund_request SET "amountMinor" = 1 WHERE id = $1`, "42501"],
        [`UPDATE refund_request SET status = 'APPROVED' WHERE id = $1`, "23514"],
        [`DELETE FROM refund_request WHERE id = $1`, "42501"],
      ] as const) {
        await c.query("BEGIN");
        await c.query(`SELECT set_config('app.current_school_id', $1, true)`, [S]);
        await expect(c.query(sql, [done.id])).rejects.toMatchObject({ code });
        await c.query("ROLLBACK");
      }
    } finally {
      c.release();
    }
  });

  it("has closed the old door: no REFUND typed against an invoice, and none from before approved", async () => {
    await expect(fees.recordPayment(bursar as never, INV, { amountMinor: 1_000, method: "CASH", kind: "REFUND" })).rejects.toThrow(/requested on the payment it returns/);
    const legacy = randomUUID();
    await admin.query(
      `INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,kind,status,"recordedById","paidAt") VALUES ($1,$2,$3,1000,'CASH','REFUND','PENDING_APPROVAL',$4,now())`,
      [legacy, S, INV, BURSAR],
    );
    await expect(fees.approvePayment(approver as never, legacy)).rejects.toThrow(/Reject it, then request the refund on the payment/);
    await expect(fees.rejectPayment(approver as never, legacy)).resolves.toMatchObject({ status: "REJECTED" });
  });
});
