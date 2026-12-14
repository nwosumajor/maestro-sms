// =============================================================================
// Voiding a receipt — maker-checker, final, and never a rewrite (stage 6b)
// =============================================================================
// A receipt is what a family holds as proof of payment, so it stops standing
// only by a decision two people took:
//
//   - VOID AND REISSUE: a receipt lost, misprinted, or whose code has gone
//     further than it should. The old one becomes VOID; the payment gets a NEW
//     receipt with its own number and code. The old number is never reused,
//     and a public check of the old code says VOID and to ask for the
//     replacement.
//   - VOID ONLY: a receipt that should no longer stand — the money was handed
//     back. The payment then has no receipt, and stays without one: issuance
//     (receipt.ts) never re-issues for a payment that has ever had a receipt,
//     so the next move of the money cannot quietly bring one back.
//
// The request is checked AGAIN inside the approval: the receipt must still be
// the ISSUED one the request named. A void is final at the database too —
// column-level UPDATE on the void columns only (rls/121) and a trigger that
// refuses anything but ISSUED -> VOID (migration 20270608000000).
// =============================================================================

import { familyNoticeFor } from "./bill-facts";
import { BadRequestException, Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { FEES_PERMISSIONS, RECEIPT_VOID_CHAIN, formatMoney, inFinanceReadScope, type PendingReceiptVoidDto } from "@sms/types";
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
import { reissueReceiptInTx } from "./receipt";

export type ReceiptVoidPayload = {
  receiptId: string;
  paymentId: string;
  number: string;
  reissue: boolean;
  reason: string;
  summary: string;
};

export interface ReceiptVoidInput {
  reason: string;
  reissue: boolean;
}

/** The void waiting for approval on a payment's receipt, if any — shown on the
 *  payment page so nobody raises a second one, and so the office can see who asked. */
export async function pendingReceiptVoidOf(tx: TenantTx, paymentId: string): Promise<PendingReceiptVoidDto | null> {
  const req = await tx.workflowRequest.findFirst({
    where: { type: "RECEIPT_VOID", state: "PENDING_REVIEW", payload: { path: ["paymentId"], equals: paymentId } },
    orderBy: { createdAt: "desc" },
    select: { id: true, payload: true, initiatorId: true, createdAt: true },
  });
  if (!req) return null;
  const pl = req.payload as ReceiptVoidPayload;
  const who = await tx.user.findFirst({ where: { id: req.initiatorId }, select: { name: true } });
  return {
    requestId: req.id,
    receiptNumber: pl.number,
    reissue: pl.reissue,
    reason: pl.reason,
    requestedByName: who?.name ?? null,
    requestedAt: req.createdAt,
  };
}

@Injectable()
export class ReceiptService {
  private readonly logger = new Logger("Receipt");

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly workflow: WorkflowService,
    hooks: WorkflowHooksService,
    private readonly notifications: NotificationService,
  ) {
    // IN the approval's transaction: if the void no longer holds, the approval
    // itself rolls back and the approver is told why.
    hooks.onFinalized(async (tx, req) => {
      if (req.state !== "APPROVED" || req.type !== "RECEIPT_VOID") return;
      await this.applyVoid(tx, req);
    });
    hooks.onCommitted(async (req) => {
      if (req.type === "RECEIPT_VOID") await this.afterDecided(req);
    });
  }

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  async requestVoid(p: Principal, receiptId: string, input: ReceiptVoidInput): Promise<{ pendingApproval: true; requestId: string }> {
    // SECURITY: 404, not 403 — a receipt names a pupil and what was paid for them.
    if (!inFinanceReadScope(p.roles)) throw new NotFoundException("Receipt not found");
    const reason = (input.reason ?? "").trim();
    if (reason.length < 3) throw new BadRequestException("Say why the receipt is being voided.");
    const raised = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const r = await tx.receipt.findFirst({
        where: { id: receiptId },
        select: {
          id: true, number: true, status: true, paymentId: true,
          payment: { select: { amountMinor: true, method: true, reference: true, invoice: { select: { reference: true, currency: true, studentId: true } } } },
        },
      });
      if (!r) throw new NotFoundException("Receipt not found");
      if (r.status !== "ISSUED") throw new BadRequestException(`${r.number} is already void.`);
      if (await pendingReceiptVoidOf(tx, r.paymentId)) {
        throw new BadRequestException(`A void of ${r.number} is already waiting for approval — it must be approved or rejected (under Approvals) first.`);
      }
      if (!(await hasSecondApprover(tx, FEES_PERMISSIONS.FEE_APPROVE, [p.userId]))) {
        throw new BadRequestException(noSecondApproverMessage("Voiding a receipt", FEES_PERMISSIONS.FEE_APPROVE));
      }
      const pupil = await tx.user.findFirst({ where: { id: r.payment.invoice.studentId }, select: { name: true } });
      const money = formatMoney(r.payment.amountMinor, r.payment.invoice.currency);
      const summary =
        `Void receipt ${r.number} — ${money} ${r.payment.method.toLowerCase()}${r.payment.reference ? ` (ref ${r.payment.reference})` : ""} ` +
        `for ${pupil?.name ?? "the pupil"} on ${r.payment.invoice.reference} — ` +
        (input.reissue
          ? "and issue a replacement with a new number and code. The payment is not changed."
          : "with NO replacement: the payment will have no receipt. The payment itself is not changed.") +
        ` Reason: ${reason.slice(0, 300)}`;
      return { number: r.number, paymentId: r.paymentId, summary };
    });
    const payload: ReceiptVoidPayload = {
      receiptId,
      paymentId: raised.paymentId,
      number: raised.number,
      reissue: Boolean(input.reissue),
      reason: reason.slice(0, 500),
      summary: raised.summary,
    };
    const req = (await this.workflow.createRequest(p, {
      type: "RECEIPT_VOID",
      title: `${payload.reissue ? "Void and reissue" : "Void"} receipt ${raised.number}`,
      // `summary` is the ONE payload field the Approvals inbox renders.
      payload: { ...payload, summary: payload.summary },
      stages: [...RECEIPT_VOID_CHAIN],
    })) as { id: string };
    await this.workflow.submit(p, req.id);
    await this.db.runAsTenant(this.ctx(p), (tx) =>
      this.audit.record(
        {
          actorId: p.userId,
          action: "fee.receipt.void.requested",
          entity: "payment",
          entityId: raised.paymentId,
          schoolId: p.schoolId,
          metadata: { workflowRequestId: req.id, receipt: raised.number, reissue: payload.reissue, reason: payload.reason },
        },
        tx,
      ),
    );
    return { pendingApproval: true, requestId: req.id };
  }

  /** The approved void, in the approval's own transaction. */
  private async applyVoid(tx: TenantTx, req: FinalizedRequest): Promise<void> {
    const pl = req.payload as ReceiptVoidPayload;
    // Lock the receipt row, then re-read it: two approvals of two requests must
    // not both act on it, and what the approver read must still be true.
    await tx.$executeRaw`SELECT id FROM "receipt" WHERE id = ${pl.receiptId}::uuid FOR UPDATE`;
    const r = await tx.receipt.findFirst({ where: { id: pl.receiptId }, select: { status: true, paymentId: true, schoolId: true } });
    if (!r || r.paymentId !== pl.paymentId) throw new BadRequestException("That receipt no longer exists — nothing was changed.");
    if (r.status !== "ISSUED") throw new BadRequestException(`${pl.number} has already been voided — nothing was changed.`);
    const approverId = (await this.lastApprover(tx, req.id)) ?? req.initiatorId;
    await tx.receipt.update({
      where: { id: pl.receiptId },
      data: { status: "VOID", voidedAt: new Date(), voidReason: pl.reason, voidedById: approverId },
    });
    const replacement = pl.reissue ? await reissueReceiptInTx(tx, { id: pl.paymentId, schoolId: r.schoolId }, approverId) : null;
    await this.audit.record(
      {
        actorId: approverId,
        action: "fee.receipt.void",
        entity: "payment",
        entityId: pl.paymentId,
        schoolId: req.schoolId,
        metadata: {
          workflowRequestId: req.id,
          requestedById: req.initiatorId,
          voided: pl.number,
          replacement: replacement?.number ?? null,
          reason: pl.reason,
        },
      },
      tx,
    );
  }

  private async lastApprover(tx: TenantTx, requestId: string): Promise<string | null> {
    const row = await tx.workflowRequest.findFirst({ where: { id: requestId }, select: { approvals: true } });
    const approvals = (row?.approvals as Array<{ approverId: string }> | null) ?? [];
    return approvals.at(-1)?.approverId ?? null;
  }

  /** After the commit: the requester hears the outcome; on approval the family
   *  hears which receipt to keep. Never fatal. */
  private async afterDecided(req: FinalizedRequest): Promise<void> {
    const ctx = { schoolId: req.schoolId, userId: req.initiatorId };
    const pl = req.payload as ReceiptVoidPayload;
    const approved = req.state === "APPROVED";
    try {
      await this.notifications.enqueue(ctx, {
        recipientId: req.initiatorId,
        type: "WORKFLOW_UPDATE",
        title: approved ? `Receipt ${pl.number} voided` : `Void of receipt ${pl.number} not approved`,
        body: approved ? pl.summary.split(" Reason:")[0] : `${pl.summary.split(" Reason:")[0]} — see the approver's comment under Approvals.`,
        data: { paymentId: pl.paymentId },
      });
      if (!approved) return;
      const facts = await this.db.runAsTenantReadOnly(ctx, async (tx) => {
        const pay = await tx.payment.findFirst({ where: { id: pl.paymentId }, select: { invoiceId: true, invoice: { select: { studentId: true } } } });
        if (!pay) return null;
        const replacement = await tx.receipt.findFirst({ where: { paymentId: pl.paymentId, status: "ISSUED" }, select: { number: true } });
        const guardians = await tx.parentChild.findMany({ where: { studentId: pay.invoice.studentId }, select: { parentId: true } });
        return { invoiceId: pay.invoiceId, replacement: replacement?.number ?? null, recipients: [...new Set([...guardians.map((g) => g.parentId), pay.invoice.studentId])] };
      });
      if (!facts) return;
      const msg = await familyNoticeFor(
        this.db, ctx, { invoiceIds: [facts.invoiceId] },
        facts.replacement ? `Receipt ${pl.number} has been replaced` : `Receipt ${pl.number} has been withdrawn`,
        facts.replacement
          ? `The school has replaced receipt ${pl.number} with ${facts.replacement}. Please keep the new one; the old one now shows as void if checked. Your payment is unchanged.`
          : `The school has withdrawn receipt ${pl.number}. It now shows as void if checked. Contact the school's finance office if you were not expecting this.`,
        formatMoney,
        { showDue: false },
      );
      await this.notifications.enqueueMany(ctx, facts.recipients, {
        type: "BILLING",
        ...msg,
        data: { paymentId: pl.paymentId },
      });
    } catch (e) {
      this.logger.warn(`receipt void notice failed for ${pl.number}: ${(e as Error).message}`);
    }
  }
}
