// =============================================================================
// AllocationService — moving money that has already been applied (stage 5b)
// =============================================================================
// Plan §4.1 / §7. Two decisions change what a family is shown to owe WITHOUT
// any money arriving, so each is maker-checker through the workflow engine — a
// DIFFERENT fee approver decides, and the change is made by the finalized hook
// in the approval's own transaction:
//
//   PAYMENT_REALLOCATION      move part of a payment from one of a pupil's
//                             invoices to another (wrong bill keyed, a fee
//                             later waived). Done by REVERSAL, never by an
//                             update: the original allocations are cancelled by
//                             negative rows naming them, and the money is
//                             allocated afresh. The history stays readable.
//
//   INVOICE_CANCEL_TO_CREDIT  cancel an invoice that HOLDS money; the money
//                             moves into the pupil's credit in the same
//                             transaction (finding F-1, the full fix). An
//                             invoice holding nothing is still cancelled at
//                             once by FeesService — there is nothing to check.
//
// Everything a request was raised on is checked AGAIN at approval, because the
// world moves in between: a payment lands, a bill is paid, a refund posts. An
// approval that no longer holds is refused and changes nothing, saying why —
// moving a different amount from the one the approver read would be approving
// something nobody approved.
//
// Payments are read in the finance read scope only (404 otherwise): a payment's
// page names every invoice of a pupil its money touches.
// =============================================================================

import { applyCreditToOpenBillsInTx } from "./credit-apply";
import { familyNoticeFor } from "./bill-facts";
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import {
  FEES_PERMISSIONS,
  INVOICE_CANCEL_TO_CREDIT_CHAIN,
  PAYMENT_REALLOCATION_CHAIN,
  formatMoney,
  inFinanceReadScope,
  type PaymentDetailDto,
  type PendingCancellationDto,
} from "@sms/types";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
  type TenantTx,
} from "../integrity/integrity.foundation";
import { WorkflowService } from "../workflow/workflow.service";
import { WorkflowHooksService, type FinalizedRequest } from "../workflow/workflow-hooks.service";
import { NotificationService } from "../notifications/notification.service";
import { hasSecondApprover, noSecondApproverMessage } from "../common/approvers";
import { allocatePayment, invoiceStatusForNet, netPaidByInvoice, netPaidMinor } from "./net-paid";
import { moveInvoiceMoneyToCredit } from "./credit-move";
import { openRefundNumbers, refundReservedByInvoice } from "./refund-reservations";
import { OPEN_INVOICE_STATUSES, lockInvoices, openInvoicesOf, pendingByInvoice } from "./open-invoices";
import { formatVerificationCode } from "../common/verification-code";
import { pendingReceiptVoidOf } from "./receipt.service";
import { evidenceOf, mayAddEvidence } from "./payment-evidence.service";

type ReallocationPayload = {
  paymentId: string;
  fromInvoiceId: string;
  toInvoiceId: string;
  amountMinor: number;
  currency: string;
  reason: string;
  summary: string;
};
type CancelPayload = {
  invoiceId: string;
  amountMinor: number;
  currency: string;
  reason: string;
  summary: string;
};

export interface ReallocationInput {
  fromInvoiceId: string;
  toInvoiceId: string;
  amountMinor: number;
  reason: string;
}

/** The one cancellation-into-credit awaiting a decision on this invoice. */
export async function pendingCancellationOf(tx: TenantTx, invoiceId: string): Promise<PendingCancellationDto | null> {
  const req = await tx.workflowRequest.findFirst({
    where: { type: "INVOICE_CANCEL_TO_CREDIT", state: "PENDING_REVIEW", payload: { path: ["invoiceId"], equals: invoiceId } },
    orderBy: { createdAt: "desc" },
    select: { id: true, payload: true, initiatorId: true, createdAt: true },
  });
  if (!req) return null;
  const pl = req.payload as CancelPayload;
  const who = await tx.user.findFirst({ where: { id: req.initiatorId }, select: { name: true } });
  return {
    requestId: req.id,
    amountMinor: pl.amountMinor,
    reason: pl.reason,
    requestedById: req.initiatorId,
    requestedByName: who?.name ?? null,
    requestedAt: req.createdAt,
  };
}

@Injectable()
export class AllocationService {
  private readonly logger = new Logger("Allocation");

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly workflow: WorkflowService,
    hooks: WorkflowHooksService,
    private readonly notifications: NotificationService,
  ) {
    // IN the approval's transaction: if the move no longer holds, the approval
    // itself rolls back and the approver is told why.
    hooks.onFinalized(async (tx, req) => {
      if (req.state !== "APPROVED") return;
      if (req.type === "PAYMENT_REALLOCATION") await this.applyReallocation(tx, req);
      if (req.type === "INVOICE_CANCEL_TO_CREDIT") await this.applyCancelToCredit(tx, req);
    });
    hooks.onCommitted(async (req) => {
      if (req.type === "PAYMENT_REALLOCATION" || req.type === "INVOICE_CANCEL_TO_CREDIT") await this.afterDecided(req);
    });
  }

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  private assertCanSee(p: Principal): void {
    // SECURITY: 404, not 403 — a payment's page names a pupil's invoices.
    if (!inFinanceReadScope(p.roles)) throw new NotFoundException("Payment not found");
  }

  // ---------------------------------------------------------------------------
  // Reading a payment
  // ---------------------------------------------------------------------------

  async paymentDetail(p: Principal, paymentId: string): Promise<PaymentDetailDto> {
    this.assertCanSee(p);
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const pay = await tx.payment.findFirst({
        where: { id: paymentId },
        include: {
          invoice: { select: { reference: true, currency: true, studentId: true } },
          receipts: { orderBy: { issuedAt: "asc" }, select: { id: true, number: true, status: true, issuedAt: true, verificationCode: true, voidedAt: true, voidReason: true } },
        },
      });
      if (!pay) throw new NotFoundException("Payment not found");
      const pendingReceiptVoid = pay.receipts.length ? await pendingReceiptVoidOf(tx, pay.id) : null;
      const evidence = await evidenceOf(tx, pay.id);
      const slug = pay.receipts.length
        ? (await tx.school.findFirst({ where: { id: p.schoolId }, select: { slug: true } }))?.slug ?? ""
        : "";
      const rows = await tx.paymentAllocation.findMany({
        where: { paymentId },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        include: { invoice: { select: { reference: true, status: true } } },
      });
      const people = [...new Set([pay.recordedById, pay.approvedById, pay.invoice.studentId, ...rows.map((r) => r.allocatedById)].filter((x): x is string => Boolean(x)))];
      const names = new Map(
        (await tx.user.findMany({ where: { id: { in: people } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]),
      );
      const applied = new Map<string, { invoiceId: string; invoiceReference: string; invoiceStatus: string; netMinor: number; movableMinor: number }>();
      for (const r of rows) {
        const a = applied.get(r.invoiceId) ?? { invoiceId: r.invoiceId, invoiceReference: r.invoice.reference, invoiceStatus: r.invoice.status, netMinor: 0, movableMinor: 0 };
        a.netMinor += r.amountMinor;
        applied.set(r.invoiceId, a);
      }
      // The SAME two bounds `checkMove` enforces, so the form never offers a
      // source the server must refuse (a bill cancelled into credit keeps this
      // payment's rows but has nothing left on it to move).
      const appliedIds = [...applied.keys()];
      const [invoiceNet, reservedAll, reservedMine] = appliedIds.length
        ? await Promise.all([
            netPaidByInvoice(tx, { invoiceId: { in: appliedIds } }),
            refundReservedByInvoice(tx, appliedIds),
            refundReservedByInvoice(tx, appliedIds, { paymentId }),
          ])
        : [new Map<string, number>(), new Map<string, number>(), new Map<string, number>()];
      for (const a of applied.values()) {
        a.movableMinor = Math.max(
          0,
          Math.min(a.netMinor - (reservedMine.get(a.invoiceId) ?? 0), (invoiceNet.get(a.invoiceId) ?? 0) - (reservedAll.get(a.invoiceId) ?? 0)),
        );
      }
      const pendingReq = await tx.workflowRequest.findFirst({
        where: { type: "PAYMENT_REALLOCATION", state: "PENDING_REVIEW", payload: { path: ["paymentId"], equals: paymentId } },
        orderBy: { createdAt: "desc" },
        select: { id: true, payload: true, initiatorId: true, createdAt: true },
      });
      const pendingBy = pendingReq ? await tx.user.findFirst({ where: { id: pendingReq.initiatorId }, select: { name: true } }) : null;
      const movable = pay.status === "POSTED" && pay.kind === "PAYMENT";
      const targets = movable ? await openInvoicesOf(tx, pay.invoice.studentId, pay.invoice.currency) : [];
      const req = pay.allocationRequest as { invoiceIds?: string[] | null; excessToCredit?: boolean } | null;
      return {
        id: pay.id,
        amountMinor: pay.amountMinor,
        kind: pay.kind,
        method: pay.method,
        status: pay.status,
        reference: pay.reference,
        note: pay.note,
        paidAt: pay.paidAt,
        createdAt: pay.createdAt,
        currency: pay.invoice.currency,
        recordedById: pay.recordedById,
        recordedByName: names.get(pay.recordedById) ?? null,
        approvedByName: pay.approvedById ? names.get(pay.approvedById) ?? null : null,
        studentId: pay.invoice.studentId,
        studentName: names.get(pay.invoice.studentId) ?? null,
        invoiceId: pay.invoiceId,
        invoiceReference: pay.invoice.reference,
        // Every receipt for this payment, oldest first — one ISSUED, and any
        // VOID ones kept beside it (6b) so the number a family holds is never
        // silently replaced.
        receipts: pay.receipts.map((r) => ({
          id: r.id,
          number: r.number,
          status: r.status === "VOID" ? ("VOID" as const) : ("ISSUED" as const),
          issuedAt: r.issuedAt,
          verificationCode: formatVerificationCode(r.verificationCode),
          verifyPath: `/verify/receipt/${slug}/${r.verificationCode}`,
          voidedAt: r.voidedAt,
          voidReason: r.voidReason,
        })),
        evidence,
        canAddEvidence: mayAddEvidence(p, pay),
        pendingReceiptVoid,
        canRequestReceiptVoid:
          pay.receipts.some((r) => r.status === "ISSUED") && !pendingReceiptVoid && p.permissions.includes(FEES_PERMISSIONS.FEE_MANAGE),
        allocationRequest: pay.status === "PENDING_APPROVAL" && req ? { invoiceIds: req.invoiceIds ?? null, excessToCredit: Boolean(req.excessToCredit) } : null,
        allocations: rows.map((r) => ({
          id: r.id,
          invoiceId: r.invoiceId,
          invoiceReference: r.invoice.reference,
          amountMinor: r.amountMinor,
          reversesId: r.reversesId,
          reason: r.reason,
          allocatedByName: names.get(r.allocatedById) ?? null,
          createdAt: r.createdAt,
        })),
        applied: [...applied.values()],
        pendingReallocation: pendingReq
          ? { requestId: pendingReq.id, summary: (pendingReq.payload as ReallocationPayload).summary, requestedByName: pendingBy?.name ?? null, requestedAt: pendingReq.createdAt }
          : null,
        moveTargets: targets.map((t) => ({ invoiceId: t.id, reference: t.reference, dueDate: t.dueDate, outstandingMinor: t.outstandingMinor })),
        canRequestMove: movable && !pendingReq && p.permissions.includes(FEES_PERMISSIONS.FEE_MANAGE),
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Moving a payment
  // ---------------------------------------------------------------------------

  /**
   * Everything a move rests on, checked against the ledger as it is NOW — at
   * request, and again inside the approval. Returns the figures the summary and
   * the move need, or throws naming what is wrong.
   */
  private async checkMove(tx: TenantTx, paymentId: string, input: Omit<ReallocationInput, "reason">) {
    const pay = await tx.payment.findFirst({
      where: { id: paymentId },
      select: { id: true, schoolId: true, invoiceId: true, amountMinor: true, kind: true, status: true, method: true, reference: true, paidAt: true, invoice: { select: { studentId: true, currency: true } } },
    });
    if (!pay) throw new NotFoundException("Payment not found");
    if (pay.status !== "POSTED") throw new BadRequestException("Only a posted payment can be moved — this one is not posted.");
    if (pay.kind !== "PAYMENT") {
      // A refund, an applied credit or a scholarship award is tied to the bill
      // it was made on (a scholarship's reversal reads it back from there).
      throw new BadRequestException("Only a payment received can be moved. A refund, applied credit or scholarship award stays on the invoice it was made on.");
    }
    if (input.fromInvoiceId === input.toInvoiceId) throw new BadRequestException("Choose a different invoice to move the money to.");
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) throw new BadRequestException("The amount must be above zero.");
    const [from, to] = await Promise.all([
      tx.invoice.findFirst({ where: { id: input.fromInvoiceId }, select: { id: true, reference: true, status: true, totalMinor: true, studentId: true, currency: true } }),
      tx.invoice.findFirst({ where: { id: input.toInvoiceId }, select: { id: true, reference: true, status: true, totalMinor: true, studentId: true, currency: true } }),
    ]);
    if (!from || !to) throw new NotFoundException("Invoice not found");
    if (from.studentId !== pay.invoice.studentId || to.studentId !== pay.invoice.studentId) {
      // SECURITY: the more restrictive option — money a family paid for one
      // child is moved onto another child's bill only by refunding and paying.
      throw new BadRequestException("Money can only be moved between invoices of the pupil it was paid for.");
    }
    if (from.currency !== pay.invoice.currency || to.currency !== pay.invoice.currency) {
      throw new BadRequestException(`Money is never moved across currencies — this payment is in ${pay.invoice.currency}.`);
    }
    if (to.status === "DRAFT") throw new BadRequestException(`${to.reference} is still a draft — issue it before money is moved onto it.`);
    if (!(OPEN_INVOICE_STATUSES as readonly string[]).includes(to.status)) {
      throw new BadRequestException(`${to.reference} is ${to.status.toLowerCase().replace("_", " ")} — money can only be moved onto a bill that is still owed.`);
    }
    const onFrom = await tx.paymentAllocation.aggregate({ where: { paymentId, invoiceId: from.id }, _sum: { amountMinor: true } });
    const payOnFrom = onFrom._sum.amountMinor ?? 0;
    if (input.amountMinor > payOnFrom) {
      throw new BadRequestException(`Only ${formatMoney(payOnFrom, from.currency)} of this payment is on ${from.reference}.`);
    }
    // Bounded by the invoice's NET paid too: a refund already taken off it
    // would otherwise leave it below zero.
    const fromPaid = await netPaidMinor(tx, from.id);
    if (input.amountMinor > fromPaid) {
      throw new BadRequestException(`${from.reference} has ${formatMoney(fromPaid, from.currency)} paid net of refunds — no more than that can be moved off it.`);
    }
    // Nor may it take money an open refund has promised. The ledger moves only
    // when the refund goes — and a card refund at the provider posts without a
    // re-check, since the money has left — so moving it first spends it twice.
    const [reservedOnFrom, reservedOfPayment] = await Promise.all([
      refundReservedByInvoice(tx, [from.id]).then((m) => m.get(from.id) ?? 0),
      refundReservedByInvoice(tx, [from.id], { paymentId }).then((m) => m.get(from.id) ?? 0),
    ]);
    const movable = Math.min(payOnFrom - reservedOfPayment, fromPaid - reservedOnFrom);
    if (reservedOnFrom > 0 && input.amountMinor > movable) {
      throw new BadRequestException(
        `${formatMoney(reservedOnFrom, from.currency)} on ${from.reference} is held for a refund that has not gone yet ` +
          `(${(await openRefundNumbers(tx, from.id)).join(", ")}), so at most ${formatMoney(Math.max(0, movable), from.currency)} can be moved off it. ` +
          `Finish or cancel the refund first.`,
      );
    }
    const toPaid = await netPaidMinor(tx, to.id);
    const toPending = (await pendingByInvoice(tx, [to.id])).get(to.id) ?? 0;
    const toRoom = to.totalMinor - toPaid - Math.max(0, toPending);
    if (input.amountMinor > toRoom) {
      throw new BadRequestException(
        `${to.reference} can take at most ${formatMoney(Math.max(0, toRoom), to.currency)}` +
          (toPending > 0 ? ` (${formatMoney(toPending, to.currency)} is already awaiting approval on it).` : "."),
      );
    }
    return { pay, from, to, fromPaid, toPaid };
  }

  async requestReallocation(p: Principal, paymentId: string, input: ReallocationInput): Promise<{ pendingApproval: true; requestId: string }> {
    this.assertCanSee(p);
    const reason = (input.reason ?? "").trim();
    if (reason.length < 3) throw new BadRequestException("Say why the money is being moved.");
    const raised = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const { pay, from, to, fromPaid, toPaid } = await this.checkMove(tx, paymentId, input);
      const already = await tx.workflowRequest.findFirst({
        where: { type: "PAYMENT_REALLOCATION", state: "PENDING_REVIEW", payload: { path: ["paymentId"], equals: paymentId } },
        select: { id: true },
      });
      if (already) {
        throw new BadRequestException("A move of this payment is already waiting for approval — it must be approved or rejected (under Approvals) before another is asked for.");
      }
      if (!(await hasSecondApprover(tx, FEES_PERMISSIONS.FEE_APPROVE, [p.userId]))) {
        throw new BadRequestException(noSecondApproverMessage("Moving a payment", FEES_PERMISSIONS.FEE_APPROVE));
      }
      const pupil = await tx.user.findFirst({ where: { id: from.studentId }, select: { name: true } });
      const m = (n: number) => formatMoney(n, from.currency);
      const summary =
        `Move ${m(input.amountMinor)} of a ${pay.method.toLowerCase()} payment${pay.reference ? ` (ref ${pay.reference})` : ""} ` +
        `for ${pupil?.name ?? "the pupil"} from ${from.reference} to ${to.reference}. ` +
        `${from.reference} paid ${m(fromPaid)} → ${m(fromPaid - input.amountMinor)}; ` +
        `${to.reference} paid ${m(toPaid)} → ${m(toPaid + input.amountMinor)} of ${m(to.totalMinor)}. Reason: ${reason.slice(0, 300)}`;
      return { summary, currency: from.currency, fromRef: from.reference, toRef: to.reference };
    });
    const payload: ReallocationPayload = {
      paymentId,
      fromInvoiceId: input.fromInvoiceId,
      toInvoiceId: input.toInvoiceId,
      amountMinor: input.amountMinor,
      currency: raised.currency,
      reason: reason.slice(0, 500),
      summary: raised.summary,
    };
    const req = (await this.workflow.createRequest(p, {
      type: "PAYMENT_REALLOCATION",
      title: `Move ${formatMoney(input.amountMinor, raised.currency)} from ${raised.fromRef} to ${raised.toRef}`,
      // `summary` is the ONE payload field the Approvals inbox renders.
      payload: { ...payload, summary: payload.summary },
      stages: [...PAYMENT_REALLOCATION_CHAIN],
    })) as { id: string };
    await this.workflow.submit(p, req.id);
    await this.db.runAsTenant(this.ctx(p), (tx) =>
      this.audit.record(
        {
          actorId: p.userId,
          action: "fee.payment.reallocate.requested",
          entity: "payment",
          entityId: paymentId,
          schoolId: p.schoolId,
          metadata: { workflowRequestId: req.id, fromInvoiceId: input.fromInvoiceId, toInvoiceId: input.toInvoiceId, amountMinor: input.amountMinor, currency: raised.currency },
        },
        tx,
      ),
    );
    return { pendingApproval: true, requestId: req.id };
  }

  /** The approved move, in the approval's transaction. */
  private async applyReallocation(tx: TenantTx, req: FinalizedRequest): Promise<void> {
    const pl = req.payload as ReallocationPayload;
    await lockInvoices(tx, [pl.fromInvoiceId, pl.toInvoiceId]);
    await tx.$executeRaw`SELECT id FROM "payment" WHERE id = ${pl.paymentId}::uuid FOR UPDATE`;
    let checked;
    try {
      checked = await this.checkMove(tx, pl.paymentId, pl);
    } catch (e) {
      throw new ConflictException(
        `This move no longer holds, so nothing was moved: ${(e as Error).message} Reject it, and ask again if a move is still wanted.`,
      );
    }
    const approverId = await this.lastApprover(tx, req.id);
    const actor = approverId ?? req.initiatorId;
    // REVERSE, never update: cancel every live allocation of this payment on
    // the source invoice with a negative row naming it, then allocate afresh —
    // what stays on the source, and what moves.
    const onFrom = await tx.paymentAllocation.findMany({
      where: { paymentId: pl.paymentId, invoiceId: pl.fromInvoiceId, amountMinor: { gt: 0 } },
      select: { id: true, amountMinor: true },
    });
    const reversed = new Set(
      (
        await tx.paymentAllocation.findMany({
          where: { reversesId: { in: onFrom.map((a) => a.id) } },
          select: { reversesId: true },
        })
      ).map((r) => r.reversesId),
    );
    const live = onFrom.filter((a) => !reversed.has(a.id));
    const liveTotal = live.reduce((n, a) => n + a.amountMinor, 0);
    if (liveTotal < pl.amountMinor) {
      throw new ConflictException("This payment's allocations on the source invoice do not cover the move — nothing was moved.");
    }
    const why = `moved: ${pl.reason}`.slice(0, 500);
    await allocatePayment(
      tx,
      { id: checked.pay.id, schoolId: checked.pay.schoolId, invoiceId: checked.pay.invoiceId, amountMinor: checked.pay.amountMinor, kind: checked.pay.kind },
      actor,
      {
        reason: why,
        lines: [
          ...live.map((a) => ({ invoiceId: pl.fromInvoiceId, amountMinor: -a.amountMinor, reversesId: a.id })),
          { invoiceId: pl.fromInvoiceId, amountMinor: liveTotal - pl.amountMinor },
          { invoiceId: pl.toInvoiceId, amountMinor: pl.amountMinor },
        ],
      },
    );
    // Both bills' statuses follow their money. A CANCELLED source keeps its
    // status — moving money OFF a bill cancelled before stage 5b is exactly how
    // money stranded there (F-1) is put right.
    for (const inv of [checked.from, checked.to]) {
      if (inv.status === "CANCELLED") continue;
      const net = await netPaidMinor(tx, inv.id);
      await tx.invoice.update({ where: { id: inv.id }, data: { status: invoiceStatusForNet(net, inv.totalMinor) } });
    }
    await this.audit.record(
      {
        actorId: actor,
        action: "fee.payment.reallocated",
        entity: "payment",
        entityId: pl.paymentId,
        schoolId: req.schoolId,
        metadata: {
          workflowRequestId: req.id,
          requestedById: req.initiatorId,
          fromInvoiceId: pl.fromInvoiceId,
          toInvoiceId: pl.toInvoiceId,
          amountMinor: pl.amountMinor,
          currency: pl.currency,
          reversedAllocationIds: live.map((a) => a.id),
        },
      },
      tx,
    );
  }

  // ---------------------------------------------------------------------------
  // Cancelling an invoice that holds money
  // ---------------------------------------------------------------------------

  /** Called by FeesService.cancelInvoice when the invoice holds money. */
  async requestCancelToCredit(p: Principal, invoiceId: string, reason: string): Promise<{ pendingApproval: true; requestId: string; creditMinor: number }> {
    const why = reason.trim().slice(0, 500);
    const raised = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const { inv, paid } = await this.checkCancel(tx, invoiceId, null);
      if (await pendingCancellationOf(tx, invoiceId)) {
        throw new BadRequestException("Cancelling this invoice is already waiting for approval — it must be approved or rejected (under Approvals) first.");
      }
      if (!(await hasSecondApprover(tx, FEES_PERMISSIONS.FEE_APPROVE, [p.userId]))) {
        throw new BadRequestException(noSecondApproverMessage("Cancelling an invoice that holds money", FEES_PERMISSIONS.FEE_APPROVE));
      }
      const pupil = await tx.user.findFirst({ where: { id: inv.studentId }, select: { name: true } });
      const m = (n: number) => formatMoney(n, inv.currency);
      const summary =
        `Cancel ${inv.reference} (${pupil?.name ?? "the pupil"}, ${m(inv.totalMinor)}) and move the ${m(paid)} already paid on it into ` +
        `${pupil?.name ?? "the pupil"}'s credit, where it can be applied to another bill or refunded. Reason: ${why}`;
      return { inv, paid, summary };
    });
    const payload: CancelPayload = { invoiceId, amountMinor: raised.paid, currency: raised.inv.currency, reason: why, summary: raised.summary };
    const req = (await this.workflow.createRequest(p, {
      type: "INVOICE_CANCEL_TO_CREDIT",
      title: `Cancel ${raised.inv.reference} into credit`,
      payload: { ...payload, summary: payload.summary },
      stages: [...INVOICE_CANCEL_TO_CREDIT_CHAIN],
    })) as { id: string };
    await this.workflow.submit(p, req.id);
    await this.db.runAsTenant(this.ctx(p), (tx) =>
      this.audit.record(
        {
          actorId: p.userId,
          action: "fee.invoice.cancel.requested",
          entity: "invoice",
          entityId: invoiceId,
          schoolId: p.schoolId,
          metadata: { workflowRequestId: req.id, creditMinor: raised.paid, currency: raised.inv.currency, reason: why },
        },
        tx,
      ),
    );
    return { pendingApproval: true, requestId: req.id, creditMinor: raised.paid };
  }

  /** What a cancel-into-credit rests on — at request (`expected` null) and at
   *  approval (`expected` the amount the approver read). */
  private async checkCancel(tx: TenantTx, invoiceId: string, expected: number | null) {
    const inv = await tx.invoice.findFirst({
      where: { id: invoiceId },
      select: { id: true, reference: true, status: true, studentId: true, currency: true, totalMinor: true },
    });
    if (!inv) throw new NotFoundException("Invoice not found");
    if (inv.status === "CANCELLED") throw new BadRequestException("This invoice is already cancelled.");
    const pending = (await pendingByInvoice(tx, [invoiceId])).get(invoiceId) ?? 0;
    const waiting = await tx.payment.count({ where: { invoiceId, status: "PENDING_APPROVAL" } });
    if (waiting > 0 || pending !== 0) {
      throw new BadRequestException("A payment on this invoice is waiting for approval. Approve or reject it first — what it holds must be settled before it can be cancelled.");
    }
    // Every penny paid moves to credit, so an open refund — whose money has not
    // left the ledger yet — would be paid twice: once as credit, once when it
    // goes (a card refund at the provider posts without asking). Refused, like
    // a payment awaiting approval, rather than shared out.
    const refunds = await openRefundNumbers(tx, invoiceId);
    if (refunds.length > 0) {
      throw new BadRequestException(
        `A refund of money on this invoice has not gone yet (${refunds.join(", ")}). Finish or cancel it first — what it holds must be settled before the invoice can be cancelled.`,
      );
    }
    const paid = await netPaidMinor(tx, invoiceId);
    if (paid <= 0) throw new BadRequestException("Nothing is paid on this invoice, so there is nothing to move into credit — cancel it directly.");
    if (expected !== null && paid !== expected) {
      throw new BadRequestException(
        `The money on it has changed since this was asked for: ${formatMoney(expected, inv.currency)} then, ${formatMoney(paid, inv.currency)} now.`,
      );
    }
    return { inv, paid };
  }

  private async applyCancelToCredit(tx: TenantTx, req: FinalizedRequest): Promise<void> {
    const pl = req.payload as CancelPayload;
    await lockInvoices(tx, [pl.invoiceId]);
    let checked;
    try {
      checked = await this.checkCancel(tx, pl.invoiceId, pl.amountMinor);
    } catch (e) {
      throw new ConflictException(`This cancellation no longer holds, so nothing was changed: ${(e as Error).message} Reject it, and ask again if it is still wanted.`);
    }
    const approverId = await this.lastApprover(tx, req.id);
    const actor = approverId ?? req.initiatorId;
    await moveInvoiceMoneyToCredit(tx, {
      schoolId: req.schoolId,
      invoice: checked.inv,
      amountMinor: checked.paid,
      reason: "INVOICE_CANCELLED",
      actorId: actor,
      note: `Invoice ${checked.inv.reference} cancelled — what was paid on it moved to credit`,
    });
    await tx.invoice.update({
      where: { id: pl.invoiceId },
      data: { status: "CANCELLED", cancelledAt: new Date(), cancellationReason: pl.reason },
    });
    // The credit goes straight to the pupil's other open bills, oldest due
    // first (fees/credit-apply.ts). The bill just cancelled is no longer open.
    await applyCreditToOpenBillsInTx(tx, { schoolId: req.schoolId, actorId: actor, audit: this.audit }, checked.inv.studentId, checked.inv.currency);
    await this.audit.record(
      {
        actorId: actor,
        action: "fee.invoice.cancel",
        entity: "invoice",
        entityId: pl.invoiceId,
        schoolId: req.schoolId,
        metadata: {
          workflowRequestId: req.id,
          requestedById: req.initiatorId,
          reason: pl.reason,
          previousStatus: checked.inv.status,
          creditMinor: checked.paid,
          currency: checked.inv.currency,
        },
      },
      tx,
    );
  }

  // ---------------------------------------------------------------------------

  private async lastApprover(tx: TenantTx, requestId: string): Promise<string | null> {
    const row = await tx.workflowRequest.findFirst({ where: { id: requestId }, select: { approvals: true } });
    const approvals = (row?.approvals as Array<{ approverId: string }> | null) ?? [];
    return approvals.at(-1)?.approverId ?? null;
  }

  /** After the commit: the requester hears the outcome; on approval the family
   *  hears what changed on their bills. Never fatal. */
  private async afterDecided(req: FinalizedRequest): Promise<void> {
    const ctx = { schoolId: req.schoolId, userId: req.initiatorId };
    try {
      const approved = req.state === "APPROVED";
      if (req.type === "PAYMENT_REALLOCATION") {
        const pl = req.payload as ReallocationPayload;
        await this.notifications.enqueue(ctx, {
          recipientId: req.initiatorId,
          type: "WORKFLOW_UPDATE",
          title: approved ? "Payment moved" : "Payment move not approved",
          body: approved ? pl.summary.split(" Reason:")[0] : `${pl.summary.split(" Reason:")[0]} — see the approver's comment under Approvals.`,
          data: { paymentId: pl.paymentId },
        });
        if (!approved) return;
        const facts = await this.db.runAsTenantReadOnly(ctx, async (tx) => {
          const [from, to] = await Promise.all([
            tx.invoice.findFirst({ where: { id: pl.fromInvoiceId }, select: { reference: true, studentId: true } }),
            tx.invoice.findFirst({ where: { id: pl.toInvoiceId }, select: { reference: true } }),
          ]);
          if (!from || !to) return null;
          const guardians = await tx.parentChild.findMany({ where: { studentId: from.studentId }, select: { parentId: true } });
          return { from, to, recipients: [...new Set([...guardians.map((g) => g.parentId), from.studentId])] };
        });
        if (!facts) return;
        // The REASON is not sent: it is the office's note to the approver.
        await this.notifications.enqueueMany(ctx, facts.recipients, {
          type: "BILLING",
          title: "A payment was moved between your bills",
          body: `${formatMoney(pl.amountMinor, pl.currency)} you had paid on invoice ${facts.from.reference} now counts towards invoice ${facts.to.reference}. Nothing more was charged; both bills show the change.`,
          data: { invoiceId: pl.toInvoiceId },
        });
        return;
      }
      const pl = req.payload as CancelPayload;
      await this.notifications.enqueue(ctx, {
        recipientId: req.initiatorId,
        type: "WORKFLOW_UPDATE",
        title: approved ? "Invoice cancelled into credit" : "Cancellation not approved",
        body: approved ? pl.summary.split(" Reason:")[0] : `${pl.summary.split(" Reason:")[0]} — see the approver's comment under Approvals.`,
        data: { invoiceId: pl.invoiceId },
      });
      if (!approved) return;
      const facts = await this.db.runAsTenantReadOnly(ctx, async (tx) => {
        const inv = await tx.invoice.findFirst({ where: { id: pl.invoiceId }, select: { reference: true, studentId: true, status: true } });
        if (!inv || inv.status !== "CANCELLED") return null;
        const guardians = await tx.parentChild.findMany({ where: { studentId: inv.studentId }, select: { parentId: true } });
        return { inv, recipients: [...new Set([...guardians.map((g) => g.parentId), inv.studentId])] };
      });
      if (!facts) return;
      const msg = await familyNoticeFor(
        this.db, ctx, { invoiceIds: [pl.invoiceId] },
        "Invoice cancelled — your payment is now credit",
        `Invoice ${facts.inv.reference} has been cancelled by the school and is no longer due. The ${formatMoney(pl.amountMinor, pl.currency)} you had paid on it is now credit on the account. ` +
          "Credit is applied automatically to the pupil's open bills, oldest due first, and anything left pays the next bill when it is issued — or the school can refund it to you.",
        formatMoney,
        { showDue: false },
      );
      await this.notifications.enqueueMany(ctx, facts.recipients, {
        // The ESSENTIAL invoice type, as the ordinary cancellation uses: a
        // family that muted billing mail must not keep the demand and miss this.
        type: "INVOICE_ISSUED",
        ...msg,
        data: { invoiceId: pl.invoiceId, reference: facts.inv.reference },
      });
    } catch (err) {
      this.logger.warn(`allocation decision notice failed for ${req.id}: ${String(err)}`);
    }
  }
}
