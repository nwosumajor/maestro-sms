// =============================================================================
// Refund requests (finance stage 7a)
// =============================================================================
// Money going BACK to a family, named against the payment it returns. Before
// this a refund was a REFUND payment typed against an INVOICE, approved, and
// pushed to whichever card charge on that invoice looked big enough — so
// nothing said which payment was being returned, nothing held the amount while
// it waited, and two refunds raised a minute apart could each pass a check
// that could not see the other.
//
//   REQUEST   names the payment and the invoice it comes off. What may still be
//             refunded is ONE rule (`refundableAmount` in @sms/types), read
//             under the invoice and payment row locks, and the open requests
//             ARE the reservation. A double-click is one request (the client's
//             idempotency key is unique per school).
//   APPROVE   a DIFFERENT fee approver, through the workflow engine. The hook
//             re-checks the amount in the approval's own transaction, because
//             money moves while a request waits.
//   PROCESS   the money actually leaves: the payout method and the reference
//             that proves it are recorded, and only THEN is the ledger written
//             — a POSTED REFUND payment, allocated against the invoice, in the
//             same transaction. A payment refunded in FULL has its receipt
//             voided in that transaction too: the receipt said the school holds
//             this money, and it no longer does.
//   CANCEL    an approved or failed refund that has not gone. A request still
//             awaiting a decision is ended by the approver rejecting it — the
//             engine has no withdraw, and a cancel that left the approval
//             standing in somebody's queue would be a control that only
//             appears to work.
//
// The family is told when a refund is approved and when it is sent; the office
// is told nothing it did not do itself (the engine already notifies the
// requester of the decision).
// =============================================================================

import { familyNoticeFor } from "./bill-facts";
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { Prisma } from "@sms/db";
import {
  FEES_PERMISSIONS,
  OPEN_REFUND_STATUSES,
  REFUND_PAYOUT_METHODS,
  REFUND_REQUEST_CHAIN,
  REFUND_STATUSES,
  formatMoney,
  inFinanceReadScope,
  maskDestination,
  refundLimitReason,
  refundableAmount,
  PAYSTACK_CURRENCIES,
  type PaymentRefundsDto,
  type RefundDestination,
  type RefundPayoutMethod,
  type RefundQueuePageDto,
  type RefundRequestDto,
  type RefundablePartDto,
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
import { refundReservedByInvoice } from "./refund-reservations";
import { reserveDocumentNumbers } from "./invoice-number";
import { wasChargedBack } from "./chargeback";

/** Said wherever a charged-back payment meets a refund (stage 7b). */
const CHARGED_BACK = "The payer's bank already took this money back in a chargeback — it is not refunded again.";
import { PaystackService } from "../payments/paystack.service";
import { verifiedInvoiceCharge } from "../payments/checkout-seal";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";

import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
/** The hourly sweep's queue (scheduler + processor in this module). */
export const REFUND_RECOVERY_QUEUE = "refund-recovery";
export const REFUND_RECOVERY_JOB = "refund-recovery";
export const REFUND_RECOVERY_SCHEDULER_ID = "refund-recovery-scheduler";
/** Hourly, at :23 — away from the mobile-money sweep's :17. */
export const DEFAULT_REFUND_RECOVERY_CRON = "23 * * * *";
/** At most this many card refunds asked about per run, oldest first. */
const REFUND_SWEEP_LIMIT = 200;
/** An attempt whose answer never arrived is called FAILED only when the
 *  provider has had this long to show it and still has no record of it. */
const NO_RECORD_AFTER_MS = 30 * 60 * 1000;

export interface RefundRecoveryResult {
  scanned: number;
  /** The provider confirmed the money went: posted now. */
  processed: number;
  /** The provider says it failed, or has no record of it: nothing was refunded. */
  refundsFailed: number;
  stillProcessing: number;
  /** Refunds this run could not check at all (an error) — named in the log. The
   *  `failed` the jobs console reads: work the RUN could not do, not a refund
   *  the provider declined. */
  failed: number;
  backlog?: number;
}

export type RefundRequestPayload = {
  refundRequestId: string;
  number: string;
  paymentId: string;
  invoiceId: string;
  amountMinor: number;
  currency: string;
  summary: string;
};

export interface RefundRequestInput {
  invoiceId?: string;
  amountMinor: number;
  reason: string;
  /** MANUAL (default): the school pays it out. ORIGINAL_METHOD: back to the card
   *  that paid, through the provider that took it. */
  destinationType?: RefundDestination;
  /** Where the money goes, in words ("bank transfer to the account ending 1234"). */
  destination?: string;
  idempotencyKey: string;
}

export interface RefundPayoutInput {
  method: RefundPayoutMethod;
  reference: string;
}

const OPEN = [...OPEN_REFUND_STATUSES] as string[];

/**
 * The note a card refund ATTEMPT carries to Paystack — the only key an attempt
 * whose answer never arrived can be found again by. It was the refund NUMBER
 * alone, and that is not unique: every school numbers from its own sequence
 * (each has an RFD-2026-000001), every school's refunds sit on the ONE platform
 * account, and a resend reused the note. So the sweep could adopt ANOTHER
 * school's refund — posting ours as paid back when nothing was — or an EARLIER
 * failed attempt of our own, failing the live one so the office sent it a third
 * time and the card was refunded twice. The request id makes it this school's
 * and this refund's; the attempt number makes it this send's. The number stays
 * first so a person reading the dashboard still recognises it.
 */
export function refundAttemptNote(number: string, requestId: string, attempt: number): string {
  return `${number} ${requestId}#${attempt}`;
}

/** Paystack's refund states, read as ours: `processed` is money gone, `failed`
 *  is none; anything else (`pending`, `processing`, a state it adds later) is
 *  still on its way — never read as an outcome it does not say. */
function providerOutcome(status: string | null): "PROCESSED" | "FAILED" | "PROCESSING" {
  const s = (status ?? "").toLowerCase();
  if (s === "processed") return "PROCESSED";
  if (s === "failed") return "FAILED";
  return "PROCESSING";
}
const PAGE_SIZE = 50;

/** `onBillMinor`: what of this payment can really be on the bill now — its
 *  allocations there, never more than the bill holds. An across-payment's excess
 *  is allocated to its first bill and then moved off it into credit by a
 *  SEPARATE system refund row (credit-move.ts), so the payment's own
 *  allocations alone overstate it. */
type Part = RefundablePartDto & { onBillMinor: number };

@Injectable()
export class RefundService {
  private readonly logger = new Logger("Refund");

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly workflow: WorkflowService,
    hooks: WorkflowHooksService,
    private readonly notifications: NotificationService,
    private readonly paystack: PaystackService,
    private readonly privileged: PrivilegedDatabaseService,
  ) {
    // IN the approval's transaction: if the refund no longer fits, the
    // approval itself rolls back and the approver is told why.
    hooks.onFinalized(async (tx, req) => {
      if (req.type === "REFUND_REQUEST") await this.applyDecision(tx, req);
    });
    hooks.onCommitted(async (req) => {
      if (req.type === "REFUND_REQUEST" && req.state === "APPROVED") await this.tellFamily(req.schoolId, req.initiatorId, req.payload as RefundRequestPayload, "APPROVED");
    });
  }

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  /** SECURITY: 404, not 403 — a payment names a pupil and what was paid for them. */
  private assertFinance(p: Principal, what = "Payment not found"): void {
    if (!inFinanceReadScope(p.roles)) throw new NotFoundException(what);
  }

  // ---------------------------------------------------------------------------
  // What may still be refunded — the ONE computation, called under the locks by
  // every writer and without them by the page.
  // ---------------------------------------------------------------------------

  /** The payment's money per invoice, each part bounded by §7.4. `excludeRequestId`
   *  leaves one request out of the reservation — the one being decided or sent. */
  private async refundableParts(tx: TenantTx, paymentId: string, excludeRequestId?: string): Promise<Part[]> {
    const mine = await tx.paymentAllocation.groupBy({ by: ["invoiceId"], where: { paymentId }, _sum: { amountMinor: true } });
    const onInvoices = mine.map((m) => ({ invoiceId: m.invoiceId, minor: m._sum.amountMinor ?? 0 })).filter((m) => m.minor > 0);
    if (onInvoices.length === 0) return [];
    const ids = onInvoices.map((m) => m.invoiceId);
    const notThis = excludeRequestId ? { id: { not: excludeRequestId } } : {};
    const [invoices, paid, nonRefundable, openAllBy, mineBy, legacyPending] = await Promise.all([
      tx.invoice.findMany({ where: { id: { in: ids } }, select: { id: true, reference: true } }),
      netPaidByInvoice(tx, { invoiceId: { in: ids } }),
      tx.$queryRaw<Array<{ invoiceId: string; minor: number }>>`
        SELECT "invoiceId", SUM("amountMinor"::bigint * quantity)::float8 AS minor
          FROM invoice_line_item
         WHERE "invoiceId" = ANY(${ids}::uuid[]) AND refundable = false AND "amountMinor" > 0
         GROUP BY "invoiceId"`,
      refundReservedByInvoice(tx, ids, { excludeRequestId }),
      // What THIS payment has given back or promised: open requests AND processed
      // ones. A processed refund is booked under the refund's OWN payment, so this
      // payment's allocations never go down — counting OPEN alone let the bound
      // reset the moment a refund went, and the same payment be refunded again
      // (out of a scholarship's or credit's money on the bill). The invoice-wide
      // bound needs no such term: net paid already fell when the refund posted.
      tx.refundRequest.groupBy({ by: ["invoiceId"], where: { paymentId, status: { in: [...OPEN, "PROCESSED"] }, ...notThis }, _sum: { amountMinor: true } }),
      // Refunds of an invoice recorded before stage 7 and still awaiting approval.
      tx.payment.groupBy({ by: ["invoiceId"], where: { invoiceId: { in: ids }, kind: "REFUND", status: "PENDING_APPROVAL" }, _sum: { amountMinor: true } }),
    ]);
    const of = <T extends { invoiceId: string }>(rows: T[], pick: (r: T) => number | null | undefined) =>
      new Map(rows.map((r) => [r.invoiceId, Number(pick(r) ?? 0)]));
    const paidBy = paid;
    const nonRefBy = of(nonRefundable, (r) => r.minor);
    const openMineBy = of(mineBy, (r) => r._sum.amountMinor);
    const legacyBy = of(legacyPending, (r) => r._sum.amountMinor);
    const refOf = new Map(invoices.map((i) => [i.id, i.reference]));
    return onInvoices
      .map((m) => {
        const r = refundableAmount({
          paymentOnInvoiceMinor: m.minor,
          invoicePaidMinor: paidBy.get(m.invoiceId) ?? 0,
          nonRefundableLinesMinor: nonRefBy.get(m.invoiceId) ?? 0,
          openForPaymentMinor: openMineBy.get(m.invoiceId) ?? 0,
          openForInvoiceMinor: (openAllBy.get(m.invoiceId) ?? 0) + (legacyBy.get(m.invoiceId) ?? 0),
        });
        return {
          invoiceId: m.invoiceId,
          invoiceReference: refOf.get(m.invoiceId) ?? "",
          refundableMinor: r.refundableMinor,
          limitedBy: r.limitedBy,
          reason: refundLimitReason(r.limitedBy),
          onBillMinor: Math.max(0, Math.min(m.minor, paidBy.get(m.invoiceId) ?? 0)),
        };
      })
      .sort((a, b) => a.invoiceReference.localeCompare(b.invoiceReference));
  }

  /** Lock the invoice, then the payment — the order every money writer here takes. */
  private async lock(tx: TenantTx, invoiceId: string, paymentId: string): Promise<void> {
    await tx.$executeRaw`SELECT id FROM "invoice" WHERE id = ${invoiceId}::uuid FOR UPDATE`;
    await tx.$executeRaw`SELECT id FROM "payment" WHERE id = ${paymentId}::uuid FOR UPDATE`;
  }

  /** Why a payment is not one a refund request can name, or null. */
  private notRefundable(pay: { kind: string; status: string }): string | null {
    if (pay.kind === "REFUND") return "This is a refund itself — money already returned.";
    if (pay.kind === "CREDIT") return "This is the pupil's credit applied to a bill — no money changed hands to give back.";
    if (pay.kind === "SCHOLARSHIP") return "This is a scholarship award — it is revoked on the scholarship, not refunded.";
    if (pay.status === "PENDING_APPROVAL") return "This payment is still awaiting approval — nothing has been received yet to give back.";
    if (pay.status !== "POSTED") return "This payment was not received (it was rejected).";
    return null;
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  async paymentRefunds(p: Principal, paymentId: string): Promise<PaymentRefundsDto> {
    this.assertFinance(p);
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const pay = await tx.payment.findFirst({
        where: { id: paymentId },
        select: { id: true, kind: true, status: true, amountMinor: true, invoice: { select: { currency: true } } },
      });
      if (!pay) throw new NotFoundException("Payment not found");
      const why = this.notRefundable(pay) ?? ((await wasChargedBack(tx, paymentId)) ? CHARGED_BACK : null);
      const [parts, rows] = await Promise.all([
        why ? Promise.resolve([] as Part[]) : this.refundableParts(tx, paymentId),
        tx.refundRequest.findMany({ where: { paymentId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] }),
      ]);
      const onBills = parts.reduce((n, x) => n + x.onBillMinor, 0);
      const refunded = rows.filter((r) => r.status === "PROCESSED").reduce((n, r) => n + r.amountMinor, 0);
      const requests = await this.toDtos(tx, rows);
      return {
        currency: pay.invoice.currency,
        refundable: why === null,
        notRefundableReason: why,
        parts: parts.map(({ onBillMinor: _drop, ...part }) => part),
        totalRefundableMinor: parts.reduce((n, x) => n + x.refundableMinor, 0),
        // Received, neither on a bill nor refunded: moved to the pupil's credit.
        inCreditMinor: why === null ? Math.max(0, pay.amountMinor - onBills - refunded) : 0,
        requests,
        canRequest: why === null && p.permissions.includes(FEES_PERMISSIONS.FEE_REFUND_REQUEST),
        canProcess: p.permissions.includes(FEES_PERMISSIONS.FEE_REFUND_PROCESS),
      };
    });
  }

  /** The refunds queue — one status at a time, OLDEST FIRST, because an open
   *  refund is money a family is waiting for and the oldest has waited longest. */
  async queue(p: Principal, opts: { status?: string; page?: number }): Promise<RefundQueuePageDto> {
    this.assertFinance(p, "Not found");
    // No status asked for: the work waiting on the office — approved, not sent.
    // (An unknown one never reaches here: the route refuses it, naming the set.)
    const status = opts.status ?? "APPROVED";
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    // A finished list is a RECORD, read newest first; a list of work is a queue.
    const done = status === "PROCESSED" || status === "REJECTED" || status === "CANCELLED";
    const dir = done ? "desc" : "asc";
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const [rows, total, grouped] = await Promise.all([
        tx.refundRequest.findMany({
          where: { status },
          orderBy: [{ createdAt: dir }, { id: dir }],
          skip: (page - 1) * PAGE_SIZE,
          take: PAGE_SIZE,
        }),
        tx.refundRequest.count({ where: { status } }),
        tx.refundRequest.groupBy({ by: ["status"], _count: { _all: true } }),
      ]);
      const counts: Record<string, number> = Object.fromEntries(REFUND_STATUSES.map((s) => [s, 0]));
      for (const g of grouped) counts[g.status] = g._count._all;
      return { status, items: await this.toDtos(tx, rows), total, page, pageSize: PAGE_SIZE, counts };
    });
  }

  // ---------------------------------------------------------------------------
  // Request
  // ---------------------------------------------------------------------------

  async request(p: Principal, paymentId: string, input: RefundRequestInput): Promise<{ pendingApproval: true; id: string; number: string; requestId: string | null }> {
    this.assertFinance(p);
    const reason = (input.reason ?? "").trim();
    if (reason.length < 3) throw new BadRequestException("Say why the money is being returned.");
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) throw new BadRequestException("A refund is a whole, positive amount.");
    const key = (input.idempotencyKey ?? "").trim();
    if (key.length < 8 || key.length > 100) throw new BadRequestException("A refund request needs its idempotency key (8-100 characters).");
    const destinationType: RefundDestination = input.destinationType ?? "MANUAL";

    // The same form submitted twice is one request: hand back the first.
    const existing = await this.db.runAsTenantReadOnly(this.ctx(p), (tx) =>
      tx.refundRequest.findFirst({ where: { idempotencyKey: key }, select: { id: true, number: true, approvalRequestId: true, paymentId: true } }),
    );
    if (existing) {
      if (existing.paymentId !== paymentId) throw new ConflictException("That idempotency key was used for a different payment.");
      return { pendingApproval: true, id: existing.id, number: existing.number, requestId: existing.approvalRequestId };
    }

    // BACK TO THE CARD needs the provider to vouch for the charge FIRST, and that
    // is a network call — made before the transaction, never inside it.
    if (destinationType === "ORIGINAL_METHOD") await this.assertCardRefundable(p, paymentId, input.amountMinor);

    let created: { id: string; number: string; payload: RefundRequestPayload };
    try {
      created = await this.db.runAsTenant(this.ctx(p), async (tx) => {
        const pay = await tx.payment.findFirst({
          where: { id: paymentId },
          select: { id: true, kind: true, status: true, method: true, reference: true, amountMinor: true, invoiceId: true, invoice: { select: { currency: true } } },
        });
        if (!pay) throw new NotFoundException("Payment not found");
        const why = this.notRefundable(pay) ?? ((await wasChargedBack(tx, paymentId)) ? CHARGED_BACK : null);
        if (why) throw new BadRequestException(why);

        // Which invoice it comes off: named, or the only one the payment is on.
        const unlocked = await this.refundableParts(tx, paymentId);
        const invoiceId = input.invoiceId ?? (unlocked.length === 1 ? unlocked[0].invoiceId : undefined);
        if (!invoiceId) {
          throw new BadRequestException(
            unlocked.length === 0
              ? "None of this payment is on a bill any more — it has been moved to credit or refunded already."
              : `This payment is spread across ${unlocked.map((u) => u.invoiceReference).join(", ")} — say which invoice the refund comes off.`,
          );
        }
        await this.lock(tx, invoiceId, paymentId);
        const part = (await this.refundableParts(tx, paymentId)).find((x) => x.invoiceId === invoiceId);
        if (!part) throw new BadRequestException("This payment has no money on that invoice.");
        const currency = pay.invoice.currency;
        if (input.amountMinor > part.refundableMinor) {
          throw new BadRequestException(
            `At most ${formatMoney(part.refundableMinor, currency)} of this payment can be refunded off ${part.invoiceReference} — ${part.reason}.`,
          );
        }
        if (!(await hasSecondApprover(tx, FEES_PERMISSIONS.FEE_APPROVE, [p.userId]))) {
          throw new BadRequestException(noSecondApproverMessage("Refunding a payment", FEES_PERMISSIONS.FEE_APPROVE));
        }
        const inv = await tx.invoice.findFirst({ where: { id: invoiceId }, select: { studentId: true, reference: true } });
        if (!inv) throw new NotFoundException("Invoice not found");
        const pupil = await tx.user.findFirst({ where: { id: inv.studentId }, select: { name: true } });
        const [number] = await reserveDocumentNumbers(tx, p.schoolId, "REFUND", 1);
        const destination = maskDestination(input.destination);
        const row = await tx.refundRequest.create({
          data: {
            schoolId: p.schoolId,
            number,
            paymentId,
            invoiceId,
            studentId: inv.studentId,
            amountMinor: input.amountMinor,
            currency,
            reason: reason.slice(0, 500),
            destinationType,
            maskedDestination: destinationType === "MANUAL" ? destination : null,
            idempotencyKey: key,
            requestedById: p.userId,
          },
        });
        const money = formatMoney(input.amountMinor, currency);
        const summary =
          `Refund ${number}: return ${money} to ${pupil?.name ?? "the pupil"}'s family, off ${inv.reference}, ` +
          `from a ${formatMoney(pay.amountMinor, currency)} ${pay.method.toLowerCase().replace(/_/g, " ")} payment` +
          `${pay.reference ? ` (ref ${pay.reference})` : ""}. ` +
          (destinationType === "ORIGINAL_METHOD"
            ? "Back to the card that paid, through the card provider. "
            : `Paid out by the school${destination ? ` — ${destination}` : ""}. `) +
          `Up to ${formatMoney(part.refundableMinor, currency)} could be refunded. Reason: ${reason.slice(0, 300)}`;
        await this.audit.record(
          {
            actorId: p.userId,
            action: "fee.refund.requested",
            entity: "payment",
            entityId: paymentId,
            schoolId: p.schoolId,
            metadata: { refundRequestId: row.id, number, invoiceId, amountMinor: input.amountMinor, currency, destinationType, reason: reason.slice(0, 500) },
          },
          tx,
        );
        return {
          id: row.id,
          number,
          payload: { refundRequestId: row.id, number, paymentId, invoiceId, amountMinor: input.amountMinor, currency, summary },
        };
      });
    } catch (err) {
      // Two submissions of the same form at the same instant: the second meets
      // the unique key. It is the same request — hand it back, not a 409.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        const again = await this.db.runAsTenantReadOnly(this.ctx(p), (tx) =>
          tx.refundRequest.findFirst({ where: { idempotencyKey: key }, select: { id: true, number: true, approvalRequestId: true } }),
        );
        if (again) return { pendingApproval: true, id: again.id, number: again.number, requestId: again.approvalRequestId };
      }
      throw err;
    }

    const req = (await this.workflow.createRequest(p, {
      type: "REFUND_REQUEST",
      title: `Refund ${created.number} — ${formatMoney(created.payload.amountMinor, created.payload.currency)}`,
      // `summary` is the ONE payload field the Approvals inbox renders.
      payload: { ...created.payload, summary: created.payload.summary },
      stages: [...REFUND_REQUEST_CHAIN],
    })) as { id: string };
    await this.workflow.submit(p, req.id);
    await this.db.runAsTenant(this.ctx(p), (tx) =>
      tx.refundRequest.update({ where: { id: created.id }, data: { approvalRequestId: req.id } }),
    );
    return { pendingApproval: true, id: created.id, number: created.number, requestId: req.id };
  }

  /** The decision, in the approval's own transaction. */
  private async applyDecision(tx: TenantTx, req: FinalizedRequest): Promise<void> {
    const pl = req.payload as RefundRequestPayload;
    await this.lock(tx, pl.invoiceId, pl.paymentId);
    const row = await tx.refundRequest.findFirst({ where: { id: pl.refundRequestId } });
    if (!row) throw new BadRequestException("That refund request no longer exists — nothing was changed.");
    const approverId = (await this.lastDecider(tx, req.id)) ?? req.initiatorId;

    if (req.state === "REJECTED") {
      // A rejection — or a board veto. A refund not yet sent stops; one already
      // sent is history the veto records disapproval of, never undoes.
      if (row.status === "REQUESTED") {
        await tx.refundRequest.update({ where: { id: row.id }, data: { status: "REJECTED", decidedById: approverId, decidedAt: new Date() } });
      } else if (row.status === "APPROVED" || row.status === "FAILED") {
        await tx.refundRequest.update({
          where: { id: row.id },
          data: { status: "CANCELLED", cancelledById: approverId, cancelledAt: new Date(), cancelReason: "Vetoed after approval, before the money was sent." },
        });
      } else {
        return;
      }
      await this.audit.record(
        { actorId: approverId, action: "fee.refund.rejected", entity: "payment", entityId: pl.paymentId, schoolId: req.schoolId, metadata: { refundRequestId: row.id, number: row.number, workflowRequestId: req.id, from: row.status } },
        tx,
      );
      return;
    }
    if (req.state !== "APPROVED") return;
    if (row.status !== "REQUESTED") throw new BadRequestException(`${row.number} is ${row.status.toLowerCase()} — there is nothing to approve.`);
    if (await wasChargedBack(tx, row.paymentId)) throw new BadRequestException(`${CHARGED_BACK} Reject ${row.number}.`);
    // RE-CHECKED, because the money moves while a request waits: a reallocation,
    // another refund, the invoice cancelled into credit.
    const part = (await this.refundableParts(tx, pl.paymentId, row.id)).find((x) => x.invoiceId === row.invoiceId);
    const available = part?.refundableMinor ?? 0;
    if (row.amountMinor > available) {
      throw new BadRequestException(
        `Approving ${row.number} would refund more than this payment still holds on the invoice — at most ${formatMoney(available, row.currency)} now` +
          `${part ? ` (${part.reason})` : ""}. Reject it and raise a new request for the right amount.`,
      );
    }
    await tx.refundRequest.update({ where: { id: row.id }, data: { status: "APPROVED", decidedById: approverId, decidedAt: new Date() } });
    await this.audit.record(
      { actorId: approverId, action: "fee.refund.approved", entity: "payment", entityId: pl.paymentId, schoolId: req.schoolId, metadata: { refundRequestId: row.id, number: row.number, workflowRequestId: req.id, requestedById: row.requestedById, amountMinor: row.amountMinor } },
      tx,
    );
  }

  private async lastDecider(tx: TenantTx, requestId: string): Promise<string | null> {
    const row = await tx.workflowRequest.findFirst({ where: { id: requestId }, select: { approvals: true } });
    const approvals = (row?.approvals as Array<{ approverId: string }> | null) ?? [];
    return approvals.at(-1)?.approverId ?? null;
  }

  // ---------------------------------------------------------------------------
  // Process (a MANUAL payout) and cancel
  // ---------------------------------------------------------------------------

  /** The money has gone: record how, and only now write the ledger. */
  async recordPayout(p: Principal, id: string, input: RefundPayoutInput): Promise<RefundRequestDto> {
    this.assertFinance(p, "Refund not found");
    if (!p.permissions.includes(FEES_PERMISSIONS.FEE_REFUND_PROCESS)) throw new ForbiddenException("Sending a refund needs fee.refund.process.");
    if (!(REFUND_PAYOUT_METHODS as readonly string[]).includes(input.method)) {
      throw new BadRequestException(`A refund is paid out by ${REFUND_PAYOUT_METHODS.join(", ").toLowerCase()} — a card refund goes back through the provider, never by hand.`);
    }
    const reference = (input.reference ?? "").trim();
    if (reference.length < 2) throw new BadRequestException("Record the transfer or voucher reference that proves the money went.");

    const out = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const head = await tx.refundRequest.findFirst({ where: { id }, select: { invoiceId: true, paymentId: true } });
      if (!head) throw new NotFoundException("Refund not found");
      await this.lock(tx, head.invoiceId, head.paymentId);
      const row = await tx.refundRequest.findFirst({ where: { id } });
      if (!row) throw new NotFoundException("Refund not found");
      if (row.destinationType !== "MANUAL") throw new BadRequestException(`${row.number} goes back through the payment provider, not by hand.`);
      if (row.status !== "APPROVED" && row.status !== "FAILED") {
        throw new BadRequestException(
          row.status === "REQUESTED"
            ? `${row.number} has not been approved yet — a different fee approver decides it first (under Approvals).`
            : `${row.number} is ${row.status.toLowerCase()} — it cannot be paid out.`,
        );
      }
      if (await wasChargedBack(tx, row.paymentId)) throw new BadRequestException(`${CHARGED_BACK} Cancel ${row.number}; nothing was paid out.`);
      // Checked AGAIN against the money as it is now, the reservation of this
      // request aside: approving it did not freeze the payment.
      const part = (await this.refundableParts(tx, row.paymentId, row.id)).find((x) => x.invoiceId === row.invoiceId);
      const available = part?.refundableMinor ?? 0;
      if (row.amountMinor > available) {
        throw new BadRequestException(
          `${row.number} is for ${formatMoney(row.amountMinor, row.currency)}, but only ${formatMoney(available, row.currency)} of the payment can be refunded off the invoice now` +
            `${part ? ` (${part.reason})` : ""}. Nothing was paid out or recorded — cancel it and raise the right amount.`,
        );
      }
      await this.postRefundInTx(tx, row, {
        actorId: p.userId,
        method: input.method,
        payoutReference: reference.slice(0, 120),
        manual: true,
      });
      const after = await tx.refundRequest.findFirst({ where: { id: row.id } });
      return { dto: (await this.toDtos(tx, after ? [after] : []))[0], payload: { refundRequestId: row.id, number: row.number, paymentId: row.paymentId, invoiceId: row.invoiceId, amountMinor: row.amountMinor, currency: row.currency, summary: "" } };
    });
    await this.tellFamily(p.schoolId, p.userId, out.payload, "PROCESSED", input.method);
    return out.dto;
  }

  /**
   * The money has gone: write the ledger. The ONE writer for both doors — a
   * payout the office made by hand, and a refund the card provider confirmed —
   * so a refund is posted, allocated, receipted and audited the same way
   * however it left. Called under the invoice and payment locks.
   */
  private async postRefundInTx(
    tx: TenantTx,
    row: { id: string; schoolId: string; number: string; paymentId: string; invoiceId: string; amountMinor: number; currency: string; reason: string; decidedById: string | null; processingStartedAt: Date | null; attempts: number },
    how: { actorId: string; method: string; payoutReference: string | null; manual: boolean; providerRefundId?: string; providerStatus?: string },
  ): Promise<void> {
    const pay = await tx.payment.findFirst({ where: { id: row.paymentId }, select: { amountMinor: true } });
    const refund = await tx.payment.create({
      data: {
        schoolId: row.schoolId,
        invoiceId: row.invoiceId,
        amountMinor: row.amountMinor,
        method: how.method as "CASH" | "BANK_TRANSFER" | "CARD" | "MOBILE_MONEY" | "OTHER",
        kind: "REFUND",
        status: "POSTED",
        // The refund's OWN number, never the transfer reference: the stage-4
        // key (one reference, one standing payment per invoice) is about
        // charges, and an outgoing transfer can carry any reference at all.
        // The transfer reference is on the request, beside the decision.
        reference: row.number,
        note: `Refund ${row.number} of a payment — ${how.manual ? `paid out ${how.method.toLowerCase().replace(/_/g, " ")}, ref ${how.payoutReference ?? "-"}` : "returned to the card by the provider"}. ${row.reason}`.slice(0, 500),
        paidAt: new Date(),
        recordedById: how.actorId,
        approvedById: row.decidedById,
        // Keyed at the desk only when somebody paid it out by hand — that is
        // what a till's end of day counts.
        manual: how.manual,
      },
    });
    await allocatePayment(tx, refund, how.actorId, { reason: `refund ${row.number}` });
    const inv = await tx.invoice.findFirst({ where: { id: row.invoiceId }, select: { id: true, totalMinor: true, status: true } });
    if (inv && inv.status !== "CANCELLED") {
      await tx.invoice.update({ where: { id: inv.id }, data: { status: invoiceStatusForNet(await netPaidMinor(tx, inv.id), inv.totalMinor) } });
    }
    const now = new Date();
    await tx.refundRequest.update({
      where: { id: row.id },
      data: {
        status: "PROCESSED",
        processedById: how.actorId,
        processingStartedAt: row.processingStartedAt ?? now,
        processedAt: now,
        payoutMethod: how.method,
        payoutReference: how.payoutReference,
        refundPaymentId: refund.id,
        ...(how.manual ? { attempts: row.attempts + 1 } : {}), // the row is locked by the caller
        ...(how.providerRefundId ? { providerRefundId: how.providerRefundId } : {}),
        ...(how.providerStatus ? { providerStatus: how.providerStatus } : {}),
      },
    });
    // Refunded IN FULL: the receipt said the school holds this money, and it
    // no longer does. Voided here, under the refund's own two-person decision.
    const refundedOfPayment = await tx.refundRequest.aggregate({ where: { paymentId: row.paymentId, status: "PROCESSED" }, _sum: { amountMinor: true } });
    let voided: string | null = null;
    if (pay && (refundedOfPayment._sum.amountMinor ?? 0) >= pay.amountMinor) {
      const receipt = await tx.receipt.findFirst({ where: { paymentId: row.paymentId, status: "ISSUED" }, select: { id: true, number: true } });
      if (receipt) {
        await tx.receipt.update({
          where: { id: receipt.id },
          data: { status: "VOID", voidedAt: now, voidReason: `Refunded in full (${row.number}).`, voidedById: how.actorId },
        });
        voided = receipt.number;
      }
    }
    await this.audit.record(
      {
        actorId: how.actorId,
        action: "fee.refund.processed",
        entity: "payment",
        entityId: row.paymentId,
        schoolId: row.schoolId,
        metadata: {
          refundRequestId: row.id,
          number: row.number,
          amountMinor: row.amountMinor,
          method: how.method,
          reference: how.payoutReference,
          providerRefundId: how.providerRefundId ?? null,
          refundPaymentId: refund.id,
          receiptVoided: voided,
        },
      },
      tx,
    );
  }

  // ---------------------------------------------------------------------------
  // Back to the card (ORIGINAL_METHOD)
  // ---------------------------------------------------------------------------

  /**
   * May this payment's money go back to the card that paid it? Asked at REQUEST
   * time (so a request that cannot be sent is refused while somebody is there to
   * read why) and again at SEND time (the world moves while it waits).
   */
  private async assertCardRefundable(p: Principal, paymentId: string, amountMinor: number): Promise<{ reference: string; currency: string }> {
    const pay = await this.db.runAsTenantReadOnly(this.ctx(p), (tx) =>
      tx.payment.findFirst({
        where: { id: paymentId },
        select: { method: true, reference: true, manual: true, invoiceId: true, invoice: { select: { currency: true } } },
      }),
    );
    if (!pay) throw new NotFoundException("Payment not found");
    const manualInstead = "Refund it by hand instead (paid out by the school).";
    if (pay.method !== "CARD" || !pay.reference) throw new BadRequestException(`Only a card payment goes back to a card — this was ${pay.method.toLowerCase().replace(/_/g, " ")}. ${manualInstead}`);
    if (!(PAYSTACK_CURRENCIES as readonly string[]).includes(pay.invoice.currency)) {
      throw new BadRequestException(`The card provider does not refund ${pay.invoice.currency} here. ${manualInstead}`);
    }
    if (!this.paystack.isConfigured()) throw new BadRequestException(`The card provider is not configured for this platform. ${manualInstead}`);
    // SECURITY (finding F22): a payment keyed at the desk can be recorded as
    // CARD with any reference staff type, so the reference alone proves
    // nothing — refunded on its word, money could go to another invoice's,
    // another school's, or the recorder's own charge on the platform's shared
    // account. The PROVIDER must confirm the charge was for THIS invoice at
    // THIS school and covers the amount.
    if (!(await this.anchorIsOurs(pay.reference, pay.invoiceId, p.schoolId, amountMinor))) {
      throw new BadRequestException(
        `The card provider does not confirm that charge ${pay.reference} was this invoice's, at this school, for at least the amount. ${manualInstead}`,
      );
    }
    return { reference: pay.reference, currency: pay.invoice.currency };
  }

  /**
   * Did the GATEWAY take this charge for THIS invoice at THIS school, for at
   * least `amountMinor`? Read from Paystack's own verify — never from our row,
   * whose reference is whatever was typed. A sealed charge must verify its seal
   * (payments/checkout-seal.ts); one from before sealing must at least carry
   * this invoice and school in its metadata, which a stranger's charge cannot
   * without the payer having paid it themselves.
   */
  private async anchorIsOurs(reference: string, invoiceId: string, schoolId: string, amountMinor: number): Promise<boolean> {
    const v = await this.paystack.verifyTransaction(reference);
    if (!v || v.status !== "success" || v.amountMinor < amountMinor) return false;
    const meta = (v.metadata ?? {}) as Record<string, unknown>;
    if (meta.seal !== undefined) {
      const charge = verifiedInvoiceCharge(meta, { reference, amountMinor: v.amountMinor, currency: v.currency });
      return Boolean(charge && charge.invoiceId === invoiceId && charge.schoolId === schoolId);
    }
    return meta.kind === "invoice" && meta.invoiceId === invoiceId && meta.schoolId === schoolId;
  }

  /**
   * SEND an approved card refund. PROCESSING is COMMITTED before the provider is
   * called, so a crash, a timeout or a lost answer leaves a row that says "we may
   * have asked" — which the check and the hourly sweep resolve by asking the
   * provider. Never assumed failed: that is how a family was refunded twice.
   */
  async send(p: Principal, id: string): Promise<RefundRequestDto> {
    this.assertFinance(p, "Refund not found");
    if (!p.permissions.includes(FEES_PERMISSIONS.FEE_REFUND_PROCESS)) throw new ForbiddenException("Sending a refund needs fee.refund.process.");
    const head = await this.db.runAsTenantReadOnly(this.ctx(p), (tx) =>
      tx.refundRequest.findFirst({ where: { id }, select: { paymentId: true, amountMinor: true, destinationType: true, number: true } }),
    );
    if (!head) throw new NotFoundException("Refund not found");
    if (head.destinationType !== "ORIGINAL_METHOD") throw new BadRequestException(`${head.number} is paid out by the school — record the payout instead.`);
    const card = await this.assertCardRefundable(p, head.paymentId, head.amountMinor);

    const claimed = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const lockOn = await tx.refundRequest.findFirst({ where: { id }, select: { invoiceId: true, paymentId: true } });
      if (!lockOn) throw new NotFoundException("Refund not found");
      await this.lock(tx, lockOn.invoiceId, lockOn.paymentId);
      const row = await tx.refundRequest.findFirst({ where: { id } });
      if (!row) throw new NotFoundException("Refund not found");
      if (row.status !== "APPROVED" && row.status !== "FAILED") {
        throw new BadRequestException(
          row.status === "REQUESTED"
            ? `${row.number} has not been approved yet — a different fee approver decides it first (under Approvals).`
            : row.status === "PROCESSING"
              ? `${row.number} has already been sent to the card provider — use Check to ask what happened. Do not pay it by hand.`
              : `${row.number} is ${row.status.toLowerCase()} — it cannot be sent.`,
        );
      }
      if (await wasChargedBack(tx, row.paymentId)) throw new BadRequestException(`${CHARGED_BACK} Cancel ${row.number}; nothing was sent.`);
      const part = (await this.refundableParts(tx, row.paymentId, row.id)).find((x) => x.invoiceId === row.invoiceId);
      const available = part?.refundableMinor ?? 0;
      if (row.amountMinor > available) {
        throw new BadRequestException(
          `${row.number} is for ${formatMoney(row.amountMinor, row.currency)}, but only ${formatMoney(available, row.currency)} of the payment can be refunded off the invoice now` +
            `${part ? ` (${part.reason})` : ""}. Nothing was sent — cancel it and raise the right amount.`,
        );
      }
      await tx.refundRequest.update({
        where: { id },
        data: {
          status: "PROCESSING",
          processedById: p.userId,
          processingStartedAt: new Date(),
          attempts: row.attempts + 1, // locked above
          providerRefundId: null,
          providerStatus: null,
          failedAt: null,
          failureReason: null,
        },
      });
      await this.audit.record(
        { actorId: p.userId, action: "fee.refund.sent", entity: "payment", entityId: row.paymentId, schoolId: p.schoolId, metadata: { refundRequestId: id, number: row.number, attempt: row.attempts + 1, transactionReference: card.reference } },
        tx,
      );
      return row;
    });

    const answer = await this.paystack.createRefund({
      transactionReference: card.reference,
      amountMinor: claimed.amountMinor,
      currency: card.currency,
      merchantNote: refundAttemptNote(claimed.number, id, claimed.attempts + 1),
    });
    if (answer.outcome === "ACCEPTED") {
      await this.db.runAsTenant(this.ctx(p), (tx) =>
        tx.refundRequest.update({ where: { id }, data: { providerRefundId: answer.refundId, providerStatus: answer.status } }),
      );
      // Paystack usually answers `pending`; a refund it settled at once is posted now.
      if (providerOutcome(answer.status) === "PROCESSED") await this.settleFromProvider(p.schoolId, id, answer.refundId, answer.status);
    } else if (answer.outcome === "REJECTED") {
      await this.db.runAsTenant(this.ctx(p), async (tx) => {
        await tx.refundRequest.update({ where: { id }, data: { status: "FAILED", failedAt: new Date(), failureReason: `The card provider refused it — ${answer.error}`.slice(0, 500) } });
        await this.audit.record(
          { actorId: p.userId, action: "fee.refund.failed", entity: "payment", entityId: claimed.paymentId, schoolId: p.schoolId, metadata: { refundRequestId: id, number: claimed.number, error: answer.error } },
          tx,
        );
      });
    } else {
      // UNKNOWN: it stays PROCESSING, and says so. The check and the sweep find it.
      await this.db.runAsTenant(this.ctx(p), (tx) =>
        tx.refundRequest.update({ where: { id }, data: { providerStatus: "unknown" } }),
      );
    }
    return this.one(p, id);
  }

  /** Ask the provider what became of ONE card refund that is PROCESSING. */
  async check(p: Principal, id: string): Promise<RefundRequestDto> {
    this.assertFinance(p, "Refund not found");
    if (!p.permissions.includes(FEES_PERMISSIONS.FEE_REFUND_PROCESS)) throw new ForbiddenException("Checking a refund needs fee.refund.process.");
    const row = await this.db.runAsTenantReadOnly(this.ctx(p), (tx) => tx.refundRequest.findFirst({ where: { id } }));
    if (!row) throw new NotFoundException("Refund not found");
    if (row.status !== "PROCESSING" || row.destinationType !== "ORIGINAL_METHOD") {
      throw new BadRequestException(`${row.number} is ${row.status.toLowerCase()} — there is nothing waiting on the card provider.`);
    }
    await this.resolveWithProvider(row);
    return this.one(p, id);
  }

  /**
   * One PROCESSING card refund, asked about. Shared by the check button and the
   * sweep, so the two cannot disagree. Returns what it concluded.
   */
  private async resolveWithProvider(row: {
    id: string; schoolId: string; number: string; amountMinor: number; attempts: number; providerRefundId: string | null; processingStartedAt: Date | null; processedById: string | null; requestedById: string;
  }): Promise<"PROCESSED" | "FAILED" | "PROCESSING"> {
    let refundId = row.providerRefundId;
    let status: string | null = null;
    if (refundId) {
      const r = await this.paystack.fetchRefund(refundId);
      if (!r) return "PROCESSING"; // could not ask: ask again later
      status = r.status;
    } else {
      // The answer to the send never arrived: look for it by OUR number, from a
      // little before the attempt (clocks differ).
      const since = new Date((row.processingStartedAt ?? new Date()).getTime() - 60 * 60 * 1000);
      const found = await this.paystack.findRefundByNote({ merchantNote: refundAttemptNote(row.number, row.id, row.attempts), since });
      if (found === null) return "PROCESSING";
      if (found === "NONE") {
        const age = Date.now() - (row.processingStartedAt?.getTime() ?? 0);
        if (age < NO_RECORD_AFTER_MS) return "PROCESSING";
        await this.markFailed(row, "The card provider has no record of this refund — nothing was refunded. Send it again, or cancel it.");
        return "FAILED";
      }
      if (found.amountMinor !== row.amountMinor) {
        // Our note on a refund of a different amount is not ours to adopt. Left
        // PROCESSING, never FAILED — a wrongly failed refund is sent again, and a
        // card refunded twice is the one outcome this path exists to prevent.
        this.logger.error(
          `refund ${row.number} (school ${row.schoolId}): Paystack refund ${found.refundId} carries our note but is for ${found.amountMinor}, not ${row.amountMinor} — not adopted; check it by hand`,
        );
        return "PROCESSING";
      }
      refundId = found.refundId;
      status = found.status;
      await this.db.runAsTenant({ schoolId: row.schoolId, userId: row.processedById ?? row.requestedById }, (tx) =>
        tx.refundRequest.update({ where: { id: row.id }, data: { providerRefundId: refundId, providerStatus: status } }),
      );
    }
    const outcome = providerOutcome(status);
    if (outcome === "PROCESSED") {
      await this.settleFromProvider(row.schoolId, row.id, refundId!, status!);
      return "PROCESSED";
    }
    if (outcome === "FAILED") {
      await this.markFailed(row, `The card provider reports the refund ${status}. Nothing was refunded — send it again, or cancel it.`);
      return "FAILED";
    }
    await this.db.runAsTenant({ schoolId: row.schoolId, userId: row.processedById ?? row.requestedById }, (tx) =>
      tx.refundRequest.update({ where: { id: row.id }, data: { providerStatus: status } }),
    );
    return "PROCESSING";
  }

  private async markFailed(row: { id: string; schoolId: string; number: string; processedById: string | null; requestedById: string }, reason: string): Promise<void> {
    const actorId = row.processedById ?? row.requestedById;
    await this.db.runAsTenant({ schoolId: row.schoolId, userId: actorId }, async (tx) => {
      const claimed = await tx.refundRequest.updateMany({
        where: { id: row.id, status: "PROCESSING" },
        data: { status: "FAILED", failedAt: new Date(), failureReason: reason.slice(0, 500) },
      });
      if (claimed.count === 0) return;
      const r = await tx.refundRequest.findFirst({ where: { id: row.id }, select: { paymentId: true } });
      await this.audit.record(
        { actorId, action: "fee.refund.failed", entity: "payment", entityId: r?.paymentId ?? row.id, schoolId: row.schoolId, metadata: { refundRequestId: row.id, number: row.number, reason } },
        tx,
      );
    });
  }

  /** The provider says the money has gone: post it — once, under the locks. */
  private async settleFromProvider(schoolId: string, id: string, refundId: string, providerStatus: string): Promise<void> {
    const done = await this.db.runAsTenant({ schoolId, userId: "00000000-0000-0000-0000-000000000000" }, async (tx) => {
      const lockOn = await tx.refundRequest.findFirst({ where: { id }, select: { invoiceId: true, paymentId: true } });
      if (!lockOn) return null;
      await this.lock(tx, lockOn.invoiceId, lockOn.paymentId);
      const row = await tx.refundRequest.findFirst({ where: { id } });
      // Posted already (the check and the sweep raced): nothing to do, twice over.
      if (!row || row.status !== "PROCESSING") return null;
      await this.postRefundInTx(tx, row, {
        actorId: row.processedById ?? row.requestedById,
        method: "CARD",
        payoutReference: refundId,
        manual: false,
        providerRefundId: refundId,
        providerStatus,
      });
      return { actorId: row.processedById ?? row.requestedById, payload: { refundRequestId: row.id, number: row.number, paymentId: row.paymentId, invoiceId: row.invoiceId, amountMinor: row.amountMinor, currency: row.currency, summary: "" } };
    });
    if (done) await this.tellFamily(schoolId, done.actorId, done.payload, "PROCESSED", "CARD");
  }

  /**
   * The hourly sweep: every card refund still PROCESSING, across the fleet,
   * oldest first, asked about. A refund the provider settled days later is posted
   * here; one it has no record of is failed (and can be sent again). One school's
   * failure does not end the run — it is counted and named.
   */
  @RunsPrivileged({ timeoutMs: 600_000 })
  async recoverProcessing(trigger: "SCHEDULED" | "MANUAL"): Promise<RefundRecoveryResult> {
    const result: RefundRecoveryResult = { scanned: 0, processed: 0, refundsFailed: 0, stillProcessing: 0, failed: 0 };
    const client = this.privileged.client;
    if (!client) {
      if (trigger === "SCHEDULED") this.logger.log("refund recovery skipped (no privileged client)");
      return result;
    }
    if (!this.paystack.isConfigured()) return result;
    const due = { status: "PROCESSING", destinationType: "ORIGINAL_METHOD", processingStartedAt: { lt: new Date(Date.now() - 2 * 60 * 1000) } };
    const rows = await client.refundRequest.findMany({
      where: due,
      orderBy: [{ processingStartedAt: "asc" }, { id: "asc" }],
      take: REFUND_SWEEP_LIMIT,
      select: { id: true, schoolId: true, number: true, amountMinor: true, attempts: true, providerRefundId: true, processingStartedAt: true, processedById: true, requestedById: true },
    });
    result.scanned = rows.length;
    if (rows.length === REFUND_SWEEP_LIMIT) {
      result.backlog = Math.max(0, (await client.refundRequest.count({ where: due })) - rows.length);
      this.logger.warn(`refund recovery hit its ${REFUND_SWEEP_LIMIT} cap; ${result.backlog} more remain`);
    }
    for (const row of rows) {
      try {
        const outcome = await this.resolveWithProvider(row);
        if (outcome === "PROCESSED") result.processed++;
        else if (outcome === "FAILED") result.refundsFailed++;
        else result.stillProcessing++;
      } catch (err) {
        result.failed++;
        this.logger.error(`refund recovery: ${row.number} (school ${row.schoolId}) could not be checked — ${(err as Error).message}`);
      }
    }
    return result;
  }

  private async one(p: Principal, id: string): Promise<RefundRequestDto> {
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const row = await tx.refundRequest.findFirst({ where: { id } });
      if (!row) throw new NotFoundException("Refund not found");
      return (await this.toDtos(tx, [row]))[0];
    });
  }

  /** An approved or failed refund that has not gone. Releases the reservation. */
  async cancel(p: Principal, id: string, input: { reason: string }): Promise<RefundRequestDto> {
    this.assertFinance(p, "Refund not found");
    if (!p.permissions.includes(FEES_PERMISSIONS.FEE_REFUND_REQUEST) && !p.permissions.includes(FEES_PERMISSIONS.FEE_REFUND_PROCESS)) {
      throw new ForbiddenException("Cancelling a refund needs fee.refund.request or fee.refund.process.");
    }
    const reason = (input.reason ?? "").trim();
    if (reason.length < 3) throw new BadRequestException("Say why the refund is being cancelled.");
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const head = await tx.refundRequest.findFirst({ where: { id }, select: { invoiceId: true, paymentId: true } });
      if (!head) throw new NotFoundException("Refund not found");
      await this.lock(tx, head.invoiceId, head.paymentId);
      const row = await tx.refundRequest.findFirst({ where: { id } });
      if (!row) throw new NotFoundException("Refund not found");
      if (row.status === "REQUESTED") {
        throw new BadRequestException(`${row.number} is waiting for a decision — the fee approver rejects it (under Approvals); it cannot be withdrawn around them.`);
      }
      if (row.status !== "APPROVED" && row.status !== "FAILED") throw new BadRequestException(`${row.number} is ${row.status.toLowerCase()} — it cannot be cancelled.`);
      await tx.refundRequest.update({
        where: { id },
        data: { status: "CANCELLED", cancelledById: p.userId, cancelledAt: new Date(), cancelReason: reason.slice(0, 500) },
      });
      await this.audit.record(
        { actorId: p.userId, action: "fee.refund.cancelled", entity: "payment", entityId: row.paymentId, schoolId: p.schoolId, metadata: { refundRequestId: id, number: row.number, from: row.status, reason: reason.slice(0, 500) } },
        tx,
      );
      const after = await tx.refundRequest.findFirst({ where: { id } });
      return (await this.toDtos(tx, after ? [after] : []))[0];
    });
  }

  // ---------------------------------------------------------------------------

  private async toDtos(
    tx: TenantTx,
    rows: Array<{
      id: string; number: string; status: string; paymentId: string; invoiceId: string; studentId: string; amountMinor: number; currency: string;
      reason: string; destinationType: string; maskedDestination: string | null; requestedById: string; createdAt: Date; decidedById: string | null;
      decidedAt: Date | null; processedById: string | null; processedAt: Date | null; payoutMethod: string | null; payoutReference: string | null;
      failureReason: string | null; cancelReason: string | null;
    }>,
  ): Promise<RefundRequestDto[]> {
    if (rows.length === 0) return [];
    // ONE read for every name and ONE for every invoice — never a query per row.
    const people = [...new Set(rows.flatMap((r) => [r.studentId, r.requestedById, r.decidedById, r.processedById]).filter((x): x is string => Boolean(x)))];
    const [users, invoices] = await Promise.all([
      tx.user.findMany({ where: { id: { in: people } }, select: { id: true, name: true } }),
      tx.invoice.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.invoiceId))] } }, select: { id: true, reference: true } }),
    ]);
    const name = new Map(users.map((u) => [u.id, u.name]));
    const ref = new Map(invoices.map((i) => [i.id, i.reference]));
    const n = (id: string | null) => (id ? (name.get(id) ?? null) : null);
    return rows.map((r) => ({
      id: r.id,
      number: r.number,
      status: r.status,
      paymentId: r.paymentId,
      invoiceId: r.invoiceId,
      invoiceReference: ref.get(r.invoiceId) ?? "",
      studentId: r.studentId,
      studentName: n(r.studentId) ?? "",
      amountMinor: r.amountMinor,
      currency: r.currency,
      reason: r.reason,
      destinationType: r.destinationType,
      maskedDestination: r.maskedDestination,
      requestedByName: n(r.requestedById),
      requestedAt: r.createdAt,
      decidedByName: n(r.decidedById),
      decidedAt: r.decidedAt,
      processedByName: n(r.processedById),
      processedAt: r.processedAt,
      payoutMethod: r.payoutMethod,
      payoutReference: r.payoutReference,
      failureReason: r.failureReason,
      cancelReason: r.cancelReason,
    }));
  }

  /** Tell the family — best-effort, after the decision or the payout committed. */
  private async tellFamily(schoolId: string, actorId: string, pl: RefundRequestPayload, what: "APPROVED" | "PROCESSED", method?: string): Promise<void> {
    try {
      const ctx = { schoolId, userId: actorId };
      const recipients = await this.db.runAsTenantReadOnly(ctx, async (tx) => {
        const inv = await tx.invoice.findFirst({ where: { id: pl.invoiceId }, select: { studentId: true, reference: true } });
        if (!inv) return null;
        const guardians = await tx.parentChild.findMany({ where: { studentId: inv.studentId }, select: { parentId: true } });
        return { reference: inv.reference, ids: [...new Set([...guardians.map((g) => g.parentId), inv.studentId])] };
      });
      if (!recipients || recipients.ids.length === 0) return;
      const money = formatMoney(pl.amountMinor, pl.currency);
      const msg = await familyNoticeFor(
        this.db, ctx, { invoiceIds: [pl.invoiceId] },
        what === "APPROVED" ? `Refund ${pl.number} approved` : `Refund ${pl.number} sent`,
        what === "APPROVED"
          ? `The school has approved returning ${money} on invoice ${recipients.reference}. You will be told when it has been sent.`
          : `The school has returned ${money} on invoice ${recipients.reference}${method ? ` by ${method.toLowerCase().replace(/_/g, " ")}` : ""}. If it has not reached you within a few working days, contact the finance office quoting ${pl.number}.`,
        formatMoney,
        { showDue: false },
      );
      await this.notifications.enqueueMany(ctx, recipients.ids, {
        type: "REFUND_UPDATE",
        ...msg,
        data: { refundRequestId: pl.refundRequestId, invoiceId: pl.invoiceId, number: pl.number },
        channels: ["EMAIL"],
      });
    } catch (err) {
      // Best-effort: a notification failure never undoes a refund.
      this.logger.error(`Refund notification failed for ${pl.number}: ${String(err)}`);
    }
  }
}
