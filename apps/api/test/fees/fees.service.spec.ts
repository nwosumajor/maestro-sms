// =============================================================================
// FeesService — money math, invoice lifecycle, scoping, maker-checker
// =============================================================================
// In-memory fakes (no DB / Redis).
// =============================================================================

import { allocationsFromPayments, withAllocations } from "../support/allocations-from-payments";
import { receiptsFor } from "../support/receipts";
import { invoiceSequenceQueryRaw } from "../support/invoice-sequence";
import { FeesService } from "../../src/fees/fees.service";
import { notificationsStub } from "../support/notifications-stub";
import type { Principal, TenantContext, TenantTx } from "../../src/integrity/integrity.foundation";

interface Fakes {
  invoiceRow?: Record<string, unknown> | null;
  /** POSTED payments already on the invoice (drive net paid). */
  posted?: { amountMinor: number; kind: string }[];
  /** What has POSTED on this invoice inside the approval window — the sum the
   *  cumulative threshold is judged against. */
  recentPostedMinor?: number;
  /** The payment returned by payment.findFirst (for approve/reject). */
  pendingPayment?: Record<string, unknown> | null;
  parentLink?: { id: string } | null;
  parentChildMany?: { studentId: string; parentId: string }[];
  studentUser?: { id: string } | null;
  /** Rows matched by the optimistic PENDING_APPROVAL claim (default 1). */
  claimCount?: number;
}

function makeService(f: Fakes) {
  const createdInvoice = { id: "inv-1", studentId: "stu-1", reference: "INV-X", totalMinor: 10000, currency: "NGN", status: "DRAFT" };
  const tx = {
    // "Paid" is the sum of allocations (stage 5) — derived from this double's
    // own payment rows, the contract the deferred trigger enforces.
    get paymentAllocation() { return allocationsFromPayments(this); },
    get receipt() { return receiptsFor(this); },
    // No refund is in flight on these invoices (stage 7a reads them on the bill).
    refundRequest: { findMany: jest.fn().mockResolvedValue([]) },
    feeItem: { create: jest.fn().mockResolvedValue({ id: "fi-1" }), findMany: jest.fn().mockResolvedValue([]) },
    // The approval threshold is per-school now: 5,000,000 minor units is
    // ₦50,000 in a Nigerian school and £50,000 in a British one, so a single
    // platform constant meant a maker-checker rule that never fired. These
    // cases are all about the NGN default, so the row states it explicitly
    // rather than leaning on a fallback.
    school: {
      findFirst: jest.fn().mockResolvedValue({ currency: "NGN", paymentApprovalThresholdMinor: null }),
    },
    user: { findFirst: jest.fn().mockResolvedValue(f.studentUser === undefined ? { id: "stu-1" } : f.studentUser) },
    invoice: {
      create: jest.fn().mockResolvedValue(createdInvoice),
      findFirst: jest.fn().mockResolvedValue(f.invoiceRow === undefined ? null : withAllocations(f.invoiceRow)),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ ...createdInvoice, ...f.invoiceRow, ...data }),
      ),
    },
    invoiceLineItem: {
      create: jest.fn().mockResolvedValue({ id: "li-1" }),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    payment: {
      create: jest.fn(({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: "pay-1", ...data })),
      findFirst: jest.fn().mockResolvedValue(f.pendingPayment ?? null),
      // HONOURS `where.status`. The overpayment guard now asks for
      // PENDING_APPROVAL rows as well as POSTED ones — money awaiting a second
      // signature is money committed against the invoice — and a double that
      // returns the same rows whatever status is asked for reports the POSTED
      // fixtures as pending too, which made these cases fail with a balance
      // error. A double must model the CONTRACT, not just the call.
      findMany: jest.fn(({ where }: { where?: { status?: string } } = {}) =>
        Promise.resolve(
          ((f.posted ?? []) as Array<Record<string, unknown>>).filter((r) =>
            where?.status ? ((r.status as string | undefined) ?? "POSTED") === where.status : true,
          ),
        ),
      ),
      // The approval threshold is judged against what has already POSTED on the
      // invoice inside the window, so recordPayment always asks for that sum.
      // `recentPostedMinor` lets a case set up a SPLIT deliberately.
      aggregate: jest.fn().mockResolvedValue({ _sum: { amountMinor: f.recentPostedMinor ?? 0 } }),
      update: jest.fn(({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: "pay-1", ...data })),
      updateMany: jest.fn().mockResolvedValue({ count: f.claimCount ?? 1 }),
    },
    $executeRaw: jest.fn().mockResolvedValue(1),
    // financeReport aggregates in SQL. These fakes cannot evaluate it, and are
    // not meant to: the arithmetic is proven against a real Postgres in
    // finance-report.e2e-spec.ts. What the unit case below asserts is the SCOPE
    // decision in front of it, so an empty result set is the right stub.
    // The invoice-number sequence is modelled; any other raw query answers [].
    $queryRaw: invoiceSequenceQueryRaw(),
    // A finance reader of an invoice is shown any cancellation into credit
    // awaiting approval (stage 5b); none is pending in these cases.
    workflowRequest: { findFirst: jest.fn().mockResolvedValue(null) },
    parentChild: {
      findFirst: jest.fn().mockResolvedValue(f.parentLink ?? null),
      findMany: jest.fn().mockResolvedValue(f.parentChildMany ?? []),
    },
  } as unknown as TenantTx;

  const db = { runAsTenant: <T>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx) };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const notifications = notificationsStub();
  const paystack = { isConfigured: () => false, refund: jest.fn() };
  const service = new FeesService(db as never, audit as never, notifications as never, paystack as never, { todayInTx: async () => new Date(new Date().toISOString().slice(0, 10)) } as never);
  return { service, tx, audit, notifications, paystack };
}

const principal = (roles: string[], userId = "u-1"): Principal => ({
  schoolId: "school-A",
  userId,
  roles,
  permissions: [],
});

describe("FeesService", () => {
  it("computes invoice total from lines (amount * quantity)", async () => {
    const { service, tx } = makeService({});
    await service.createInvoice(principal(["accountant"]), {
      studentId: "stu-1",
      dueDate: "2026-07-01",
      lines: [
        { description: "Tuition", amountMinor: 50000, quantity: 1 },
        { description: "Bus", amountMinor: 2500, quantity: 2 },
      ],
    });
    expect((tx.invoice.create as jest.Mock).mock.calls[0][0].data.totalMinor).toBe(55000);
  });

  it("a small payment posts immediately -> PARTIALLY_PAID, and RECEIPTS with the balance", async () => {
    const { service, notifications, tx } = makeService({
      invoiceRow: { id: "inv-1", status: "ISSUED", studentId: "stu-1", reference: "INV-X", totalMinor: 10000, currency: "NGN" },
      posted: [],
    });
    const pay = await service.recordPayment(principal(["accountant"]), "inv-1", { amountMinor: 4000, method: "CASH" });
    expect(pay.status).toBe("POSTED");
    expect((tx.invoice.update as jest.Mock).mock.calls[0][0].data.status).toBe("PARTIALLY_PAID");
    // EVERY posted payment receipts — partial ones include the outstanding balance.
    expect(notifications.enqueue).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        type: "PAYMENT_RECEIVED",
        body: expect.stringContaining("Outstanding balance"),
      }),
    );
  });

  it("a final payment -> PAID and sends a receipt", async () => {
    const { service, notifications, tx } = makeService({
      invoiceRow: { id: "inv-1", status: "PARTIALLY_PAID", studentId: "stu-1", reference: "INV-X", totalMinor: 10000, currency: "NGN" },
      posted: [{ amountMinor: 6000, kind: "PAYMENT" }],
      parentChildMany: [{ studentId: "stu-1", parentId: "mum-1" }],
    });
    await service.recordPayment(principal(["accountant"]), "inv-1", { amountMinor: 4000, method: "BANK_TRANSFER" });
    expect((tx.invoice.update as jest.Mock).mock.calls[0][0].data.status).toBe("PAID");
    expect(notifications.enqueue).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: "PAYMENT_RECEIVED" }),
    );
  });

  it("rejects an overpayment beyond the outstanding balance", async () => {
    const { service } = makeService({
      invoiceRow: { id: "inv-1", status: "ISSUED", studentId: "stu-1", totalMinor: 10000, currency: "NGN" },
      posted: [{ amountMinor: 8000, kind: "PAYMENT" }],
    });
    await expect(
      service.recordPayment(principal(["accountant"]), "inv-1", { amountMinor: 5000, method: "CASH" }),
    ).rejects.toThrow(/exceeds/i);
  });

  // --- maker-checker ---
  it("a refund is not recorded against an invoice any more — it is requested on the payment (stage 7a); nothing is written", async () => {
    const { service, tx } = makeService({
      invoiceRow: { id: "inv-1", status: "PAID", studentId: "stu-1", totalMinor: 10000, currency: "NGN" },
      posted: [{ amountMinor: 10000, kind: "PAYMENT" }],
    });
    await expect(service.recordPayment(principal(["accountant"]), "inv-1", { amountMinor: 3000, method: "CASH", kind: "REFUND" })).rejects.toThrow(
      /requested on the payment it returns/,
    );
    expect(tx.payment.create as jest.Mock).not.toHaveBeenCalled();
    expect(tx.invoice.update as jest.Mock).not.toHaveBeenCalled();
  });

  it("a large payment posts as PENDING_APPROVAL", async () => {
    const { service } = makeService({
      invoiceRow: { id: "inv-1", status: "ISSUED", studentId: "stu-1", totalMinor: 100_000_000, currency: "NGN" },
      posted: [],
    });
    const pay = await service.recordPayment(principal(["accountant"]), "inv-1", { amountMinor: 6_000_000, method: "BANK_TRANSFER" });
    expect(pay.status).toBe("PENDING_APPROVAL");
  });

  it("the recorder cannot approve their own payment (separation of duties)", async () => {
    const { service } = makeService({
      pendingPayment: { id: "pay-1", status: "PENDING_APPROVAL", recordedById: "u-1", invoiceId: "inv-1", kind: "PAYMENT", amountMinor: 1000 },
    });
    await expect(service.approvePayment(principal(["principal"], "u-1"), "pay-1")).rejects.toThrow(/cannot approve/i);
  });

  it("a different approver posts the payment and updates the invoice", async () => {
    const { service, tx } = makeService({
      pendingPayment: { id: "pay-1", status: "PENDING_APPROVAL", recordedById: "u-2", invoiceId: "inv-1", kind: "PAYMENT", amountMinor: 10000, method: "CASH", reference: null },
      invoiceRow: { id: "inv-1", status: "ISSUED", studentId: "stu-1", totalMinor: 10000, currency: "NGN", reference: "INV-X" },
      posted: [{ amountMinor: 10000, kind: "PAYMENT" }],
    });
    const res = await service.approvePayment(principal(["principal"], "u-1"), "pay-1");
    expect(res.status).toBe("POSTED");
    // The decision is an optimistic claim on PENDING_APPROVAL, not a blind update.
    expect((tx.payment.updateMany as jest.Mock).mock.calls[0][0]).toMatchObject({
      where: { id: "pay-1", status: "PENDING_APPROVAL" },
      data: { status: "POSTED", approvedById: "u-1" },
    });
    expect((tx.invoice.update as jest.Mock).mock.calls[0][0].data.status).toBe("PAID");
  });

  // --- concurrency guards (two staff acting at once) ---
  it("recordPayment row-locks the invoice before the overpayment check", async () => {
    const { service, tx } = makeService({
      invoiceRow: { id: "inv-1", status: "ISSUED", studentId: "stu-1", reference: "INV-X", totalMinor: 10000, currency: "NGN" },
      posted: [],
    });
    await service.recordPayment(principal(["accountant"]), "inv-1", { amountMinor: 1000, method: "CASH" });
    const sql = ((tx.$executeRaw as jest.Mock).mock.calls[0][0] as string[]).join("?");
    expect(sql).toContain('"invoice"');
    expect(sql).toContain("FOR UPDATE");
  });

  it("the LOSER of a racing approve (claim matches 0 rows) gets 'not pending' and no invoice change", async () => {
    const { service, tx } = makeService({
      pendingPayment: { id: "pay-1", status: "PENDING_APPROVAL", recordedById: "u-2", invoiceId: "inv-1", kind: "PAYMENT", amountMinor: 1000 },
      claimCount: 0,
    });
    await expect(service.approvePayment(principal(["principal"], "u-1"), "pay-1")).rejects.toThrow(/not pending/i);
    expect(tx.invoice.update as jest.Mock).not.toHaveBeenCalled();
  });

  it("a reject racing an already-landed decision also loses cleanly", async () => {
    const { service } = makeService({
      pendingPayment: { id: "pay-1", status: "PENDING_APPROVAL", recordedById: "u-2", invoiceId: "inv-1", kind: "PAYMENT", amountMinor: 1000 },
      claimCount: 0,
    });
    await expect(service.rejectPayment(principal(["principal"], "u-1"), "pay-1")).rejects.toThrow(/not pending/i);
  });

  it("a parent reading another family's invoice gets 404", async () => {
    const { service } = makeService({
      invoiceRow: { id: "inv-1", studentId: "not-mine", totalMinor: 10000, status: "ISSUED", dueDate: new Date(), payments: [] },
      parentLink: null,
    });
    await expect(service.getInvoice(principal(["parent"]), "inv-1")).rejects.toThrow(/not found/i);
  });

  // Regression for the dead grant: junior_admin does school-wide fee RECORDING
  // (CLAUDE.md) and holds fee.read + fee.manage, but was not billing-wide — so
  // every invoice 404'd and there was nothing to record a payment against.
  it("junior_admin (records tier) may open any invoice — matches its fee.manage grant", async () => {
    const { service } = makeService({
      invoiceRow: { id: "inv-1", studentId: "not-mine", totalMinor: 10000, status: "ISSUED", dueDate: new Date(), payments: [] },
      parentLink: null,
    });
    await expect(service.getInvoice(principal(["junior_admin"]), "inv-1")).resolves.toMatchObject({ id: "inv-1" });
  });

  it("the finance report answers junior_admin school-wide, not scope:none", async () => {
    const { service } = makeService({});
    const report = (await service.financeReport(principal(["junior_admin"]))) as { scope: string };
    expect(report.scope).toBe("school");
  });

  // SECURITY: widening the ROW scope must not have widened AUTHORITY. Approving
  // is separately gated on fee.approve, which junior_admin does not hold — but
  // the in-service separation-of-duties rule must hold for them too.
  it("junior_admin still cannot approve a payment they recorded themselves", async () => {
    const { service } = makeService({
      pendingPayment: { id: "pay-1", status: "PENDING_APPROVAL", recordedById: "u-1", invoiceId: "inv-1", kind: "PAYMENT", amountMinor: 6_000_000 },
    });
    await expect(service.approvePayment(principal(["junior_admin"], "u-1"), "pay-1")).rejects.toThrow(/cannot approve/i);
  });

  it("a large payment recorded by junior_admin still parks as PENDING_APPROVAL", async () => {
    const { service } = makeService({
      invoiceRow: { id: "inv-1", status: "ISSUED", studentId: "stu-1", totalMinor: 100_000_000, currency: "NGN" },
      posted: [],
    });
    const pay = await service.recordPayment(principal(["junior_admin"]), "inv-1", { amountMinor: 6_000_000, method: "CASH" });
    expect(pay.status).toBe("PENDING_APPROVAL");
  });
});

// The service half of the cumulative threshold: the pure rule is covered in
// payment-approval-threshold.spec.ts; this proves recordPayment ASKS for the
// window sum and acts on it, which is where a split actually happens.
describe("FeesService — splitting a payment does not evade approval", () => {
  it("a second small payment that crosses the line posts as PENDING_APPROVAL", async () => {
    const { service } = makeService({
      invoiceRow: { id: "inv-1", studentId: "stu-1", totalMinor: 20_000_000, status: "ISSUED", currency: "NGN" },
      // NGN 30,000 already posted on this invoice today.
      recentPostedMinor: 3_000_000,
    });
    const pay = await service.recordPayment(principal(["accountant"]), "inv-1", {
      amountMinor: 3_000_000,
      method: "CASH",
    });
    expect(pay.status).toBe("PENDING_APPROVAL");
  });

  it("the same payment on a quiet invoice still posts immediately", async () => {
    const { service } = makeService({
      invoiceRow: { id: "inv-1", studentId: "stu-1", totalMinor: 20_000_000, status: "ISSUED", currency: "NGN" },
      recentPostedMinor: 0,
    });
    const pay = await service.recordPayment(principal(["accountant"]), "inv-1", {
      amountMinor: 3_000_000,
      method: "CASH",
    });
    expect(pay.status).toBe("POSTED");
  });
});
