// =============================================================================
// InvoiceSettlementService — the ONE place an online invoice payment posts
// =============================================================================
// Extracted from the Paystack webhook handler so every settlement path shares
// one idempotent implementation: the account webhook, the payer's
// verify-on-return confirm, the reconciliation sweep, and (Stripe) the billing
// webhook's kind=invoice dispatch. Idempotent on the gateway reference — the
// dedup key that makes webhook retries, verify-after-webhook and reconcile-
// after-verify all safe to race. Posts the payment, advances the invoice
// status, audit-logs, receipts payer/guardians/student, and alerts finance on
// overpayment. Lives in its own module (imported by FeesModule and
// BillingModule; imports neither).
// =============================================================================

import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { FINANCE_OFFICE_ROLES, planAllocation } from "@sms/types";
import { formatMoney } from "@sms/types";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type TenantDatabase,
  type TenantTx,
} from "../integrity/integrity.foundation";
import { SYSTEM_ACTOR_ID } from "../billing/billing.constants";

import { NotificationService } from "../notifications/notification.service";
import { SchoolStatusService } from "../foundation/school-status.service";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import { allocatePayment, invoiceStatusForNet, netPaidByInvoice, netPaidMinor } from "./net-paid";
import { lockInvoices } from "./open-invoices";

/** Who is told when money reached a gateway and we declined to post it. Same
 *  set the dispute alerts use — whoever reconciles the bank. */
// The finance office — the ONE shared definition (@sms/types).
const FINANCE_ROLES: string[] = [...FINANCE_OFFICE_ROLES];


/**
 * Did this charge land in the PLATFORM's gateway account rather than the
 * school's own bank?
 *
 * True exactly when the school has no settlement subaccount: with nothing to
 * split to, Paystack keeps the whole charge in the main account. The invoice is
 * still correctly PAID — the parent did pay — but the cash is the platform's to
 * release, and until this column existed nothing anywhere recorded that.
 *
 * Read inside the settlement transaction. There is a small window in which a
 * school registers its bank between a charge being initiated and its webhook
 * arriving, and such a payment is recorded as NOT held when it actually was.
 * That is minutes wide, self-correcting (the next charge splits properly), and
 * the alternative — trusting gateway metadata a rail may not echo — fails on
 * the rails that carry no metadata at all, which are the ones most likely to
 * land unsplit.
 */
async function settledToPlatform(tx: TenantTx, schoolId: string, reference: string, declared: string | null | undefined): Promise<boolean> {
  // WHERE THIS CHARGE'S MONEY WENT is a fact about the charge — recorded when
  // it was opened (its checkout), or by the rail it came through (a dedicated
  // account). Decided from the school's CURRENT subaccount, a transfer into an
  // account made with no split read "not held" once the school had registered
  // a bank: the platform kept the cash and nothing said it was owed.
  const attempt = await tx.paymentAttempt.findFirst({ where: { reference }, select: { splitTo: true } });
  const route = attempt?.splitTo ?? declared ?? null;
  if (route) return route === "PLATFORM";
  // Not recorded (a charge from before routes were): as it always was decided.
  const school = await tx.school.findFirst({
    where: { id: schoolId },
    select: { paystackSubaccountCode: true },
  });
  return !school?.paystackSubaccountCode;
}

export interface OnlinePaymentInput {
  schoolId: string;
  invoiceId: string;
  /** The LEDGER credit (invoice amount), in minor units — never the charged
   *  total when a payer-borne convenience fee inflated the charge. */
  creditMinor: number;
  /** What the card was actually charged (for the receipt line). */
  chargedMinor: number;
  /** Gateway reference — THE idempotency key. */
  reference: string;
  /**
   * ISO 4217 the payer was ACTUALLY charged in. Required, and checked against the
   * invoice before anything posts.
   *
   * Not defaulted, ever: the whole class of bug this guards against is a rail
   * quietly using its own currency when nobody named one. A default here would
   * reintroduce it at the last place able to catch it.
   */
  currency: string;
  /** The signed-in user who initiated checkout, when known (gets the receipt). */
  payerId?: string;
  platformFeeMinor?: number;
  /** Free-text method note (e.g. 'Online (Paystack)'). */
  note: string;
  /** Ledger method — CARD for checkout charges (default), BANK_TRANSFER for
   *  dedicated-account (virtual NUBAN) credits. */
  method?: "CARD" | "BANK_TRANSFER";
  /** Where the money landed, when the CALLER knows (a dedicated account's own
   *  record): a subaccount code or "PLATFORM". A checkout's is read from its
   *  record by reference; this is for a rail with no checkout. */
  splitTo?: string | null;
}

export type SettlementOutcome =
  | "posted"
  | "duplicate"
  | "invoice_missing"
  | "currency_mismatch"
  | "invoice_not_open"
  | "school_disabled"
  | "amount_exceeds_charge";

/**
 * Is this a credit the charge can pay for? The ledger credit must be a positive
 * whole number of minor units NO LARGER THAN what the payer was actually
 * charged, and the recorded platform fee must fit inside the charge too.
 *
 * SECURITY (finding F3, Claude Security scan 2026-10-14, HIGH): the credit came
 * from gateway METADATA, and a webhook's signature proves only that the GATEWAY
 * sent the event — not that WE wrote its metadata. Paystack's public key opens
 * a checkout from any browser with any metadata, so a NGN 100 charge declaring
 * `invoiceAmountMinor: 5000000` was credited fifty thousand naira. Written as a
 * positive comparison so NaN, a string or a fraction fails it too.
 */
export function creditFitsCharge(input: Pick<OnlinePaymentInput, "creditMinor" | "chargedMinor" | "platformFeeMinor">): boolean {
  const { creditMinor, chargedMinor } = input;
  const fee = input.platformFeeMinor ?? 0;
  return (
    Number.isSafeInteger(creditMinor) &&
    Number.isSafeInteger(chargedMinor) &&
    Number.isSafeInteger(fee) &&
    creditMinor > 0 &&
    creditMinor <= chargedMinor &&
    fee >= 0 &&
    fee <= chargedMinor
  );
}

@Injectable()
export class InvoiceSettlementService {
  private readonly logger = new Logger("Settlement");
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly notifications: NotificationService,
    private readonly schoolStatus: SchoolStatusService,
    @Optional() private readonly privileged?: PrivilegedDatabaseService,
  ) {}

  /**
   * The payer started a payment and the rail says it did NOT complete
   * (PAYMENT_FAILED, stage 8e): nothing was taken and the bill still stands.
   * Here because settlement owns every payment message to a family, whichever
   * rail moved the money. Best-effort: a notice that fails never changes what
   * was recorded. The caller tells it ONCE (on the claim out of PENDING).
   */
  async tellPayerNotCompleted(n: { schoolId: string; payerId: string; invoiceId: string; amountMinor: number; currency: string; what: string }): Promise<void> {
    try {
      const ctx = { schoolId: n.schoolId, userId: SYSTEM_ACTOR_ID };
      const inv = await this.db.runAsTenantReadOnly(ctx, (tx) => tx.invoice.findFirst({ where: { id: n.invoiceId }, select: { reference: true } }));
      await this.notifications.enqueueMany(ctx, [n.payerId], {
        type: "PAYMENT_FAILED",
        title: "Payment not completed",
        body: `The ${formatMoney(n.amountMinor, n.currency)} ${n.what}${inv ? ` towards ${inv.reference}` : ""} did not go through, so nothing was taken and the bill still stands. You can try again from the bill.`,
        data: { invoiceId: n.invoiceId },
        channels: ["EMAIL"],
      });
    } catch (err) {
      this.logger.error(`payment-not-completed notice failed: ${(err as Error).message}`);
    }
  }

  /**
   * Tell the platform owner that money arrived for a school that is switched
   * off. Best-effort, and deliberately not fatal: failing to send the alert
   * must not turn into a non-2xx that makes the rail retry for days.
   *
   * The alert is the ONLY thing standing between the payer and a silent loss,
   * because nothing else revisits this. It names the reference, so whoever
   * picks it up can find the charge on the gateway without guessing.
   */
  private async alertOwnersOfMoneyForADisabledSchool(input: OnlinePaymentInput): Promise<void> {
    try {
      const client = this.privileged?.client;
      if (!client) return;
      const [school, owners] = await Promise.all([
        client.school.findFirst({ where: { id: input.schoolId }, select: { name: true, status: true } }),
        client.user.findMany({
          where: { roles: { some: { role: { name: "super_admin" } } } },
          select: { id: true, schoolId: true },
        }),
      ]);
      const name = school?.name ?? input.schoolId;
      const title = `Payment received for ${name}, which is switched off`;
      const body =
        `${formatMoney(input.creditMinor, input.currency)} was charged (reference ${input.reference}) against an ` +
        `invoice at ${name}. The school's status is ${school?.status ?? "not ACTIVE"}, so nothing was posted to its ` +
        `ledger and no receipt was sent. The payer HAS been debited. Either reinstate the school — which restores it ` +
        `to its original and due state and lets the reconciliation sweep post this — or refund the payment on the ` +
        `gateway.`;
      for (const owner of owners) {
        await this.notifications.enqueue(
          { schoolId: owner.schoolId, userId: owner.id },
          {
            recipientId: owner.id,
            type: "OPERATOR_ALERT",
            title,
            body,
            data: { schoolId: input.schoolId, reference: input.reference, creditMinor: input.creditMinor, currency: input.currency },
            channels: ["EMAIL"],
          },
        );
      }
    } catch (e) {
      this.logger.warn(`disabled-school settlement alert failed: ${(e as Error).message}`);
    }
  }

  async applyOnlinePayment(input: OnlinePaymentInput): Promise<SettlementOutcome> {
    const { schoolId, invoiceId } = input;
    // NEVER CREDIT MORE THAN WAS CHARGED — for every rail at once, because this
    // is the one posting path (the currency and school-status guards below
    // argue the same way). Checked FIRST: it needs no database, and nothing
    // about a forged amount should reach the ledger's lock. Refused, not
    // clamped: a charge whose declared credit disagrees with what was taken is
    // not a payment we understand, and finance must look at it.
    if (!creditFitsCharge(input)) {
      await this.refuse(
        input,
        `declared credit ${String(input.creditMinor)} (fee ${String(input.platformFeeMinor ?? 0)}) does not fit the ` +
          `${String(input.chargedMinor)} ${input.currency} actually charged`,
        "A payment could not be applied (its amount does not match the charge)",
      );
      return "amount_exceeds_charge";
    }
    // A SWITCHED-OFF SCHOOL RECEIVES NOTHING.
    //
    // DISABLED means the school reaches nothing and nobody at it can sign in.
    // Money kept arriving anyway: a checkout opened before the switch was
    // thrown still calls back, and a dedicated NUBAN transfer needs no session
    // at all — a parent can pay into it at any hour. Every one of those posted
    // to a ledger nobody could open, against an invoice nobody could see, and
    // sent a receipt in the name of a school that could not answer the phone.
    //
    // Checked HERE because this is the one posting path: card, mobile money,
    // virtual account, both verify-on-return routes and the reconciliation
    // sweep all come through it, so one guard closes every rail including the
    // ones not written yet — the same argument the currency check below makes.
    //
    // It does NOT change the HTTP answer. A callback still gets 2xx; a
    // non-2xx makes a rail retry for days, and retrying will not make the
    // school active. Refusing to POST is the whole of the refusal.
    if (!(await this.schoolStatus.isActive(schoolId))) {
      // THE MONEY HAS ALREADY MOVED, so this cannot be silent. The payer has
      // been debited and the platform is now holding funds for a school that
      // is switched off; only a person can decide between reinstating the
      // school and refunding the payer. There is no sweep that will do it —
      // the reconciliation sweep looks back three days and a suspension lasts
      // as long as it lasts.
      this.logger.error(
        `settlement refused: school ${schoolId} is not ACTIVE — ${input.currency} ${input.creditMinor} ` +
          `(ref ${input.reference}) was charged and has NOT been posted to invoice ${invoiceId}. ` +
          `Reinstate the school or refund the payer.`,
      );
      await this.alertOwnersOfMoneyForADisabledSchool(input);
      return "school_disabled" as const;
    }
    // System-context write (no user): the audit actor is the invoice's creator.
    const receipt = await this.db.runAsTenant({ schoolId, userId: SYSTEM_ACTOR_ID }, async (tx) => {
      // ONE CHECKOUT ACROSS SEVERAL BILLS (stage 8b). Whether this charge covers
      // more than the bill it names is OUR record — the attempt opened with
      // this reference — never the gateway's metadata. Read here, in the one
      // posting path, so the webhook, verify-on-return and the reconciliation
      // sweep all spread it the same way.
      const covering = await tx.paymentAttempt.findFirst({
        where: { reference: input.reference, invoiceId },
        select: { spreadInvoiceIds: true },
      });
      if (covering && covering.spreadInvoiceIds.length > 1) return this.postAcross(tx, input, covering.spreadInvoiceIds);
      // LOCK THE INVOICE BEFORE READING IT, the same way `recordPayment` and
      // `approvePayment` do. This path did not, and its safety therefore rested
      // entirely on the OTHER writer taking the lock — which held for a staff
      // decision and not at all for two GATEWAY payments, because neither takes
      // one.
      //
      // Measured against a real Postgres, two online payments of 5,000,000
      // settling on one 10,000,000 invoice at the same moment: both rows post,
      // and the invoice is left **PARTIALLY_PAID** — 4 runs out of 4. Each read
      // the posted total before the other's insert, each computed a status from
      // its own stale view, and the last write won.
      //
      // Not a lost payment: a fully-paid invoice that does not say so. It is
      // then chased by the overdue reminder sweep, accrues late fees, counts in
      // receivables, and can withhold a leaver's documents — from a family that
      // has paid in full. Reachable whenever two rails land together: a card
      // charge beside a mobile-money transfer, a dedicated-NUBAN credit, or the
      // reconciliation sweep posting a missed charge while a webhook delivers
      // another.
      await tx.$executeRaw`SELECT id FROM "invoice" WHERE id = ${invoiceId}::uuid FOR UPDATE`;
      const inv = await tx.invoice.findFirst({ where: { id: invoiceId } });
      if (!inv) return "invoice_missing" as const;

      // CURRENCY MUST MATCH, and this is the ONE place that can enforce it for
      // every rail at once — card, mobile money, virtual account, verify-on-return
      // and the reconciliation sweep all post through here.
      //
      // A charge in one currency credited against an invoice in another is not an
      // approximation, it is a wrong number: NGN 5,000 against a GHS 5,000 invoice
      // marked it PAID while the school received about a tenth. Refusing leaves the
      // invoice OPEN and the payment unposted, which is recoverable — posting it
      // silently is not, because nothing downstream ever revisits a settled invoice.
      if (inv.currency !== input.currency) return "currency_mismatch" as const;
      // IDEMPOTENCY — asked BEFORE "is it open": the charge we already posted
      // is what CLOSED the invoice, so a retried webhook or a second return to
      // the page found it PAID and was reported as a refusal ("not open")
      // instead of the duplicate it is. Still AFTER the currency check, so a
      // mismatch is never masked as a duplicate.
      // The gateway RETRIES a webhook on any non-2xx / timeout
      // (and can double-deliver), and verify-on-return / reconciliation can
      // race the webhook. Without this guard each path would insert ANOTHER
      // POSTED payment for the same charge and double-credit the invoice.
      const already = await tx.payment.findFirst({
        where: { invoiceId, reference: input.reference },
        select: { id: true },
      });
      if (already) return "duplicate" as const;
      // AND THE INVOICE MUST STILL BE OPEN.
      //
      // Look at what this method does with `status` at the end: it computes one
      // from the payments and WRITES IT OVER whatever the invoice had. So
      // settling a charge onto a CANCELLED invoice does not merely record money
      // in an odd place — it RESURRECTS the invoice as PARTIALLY_PAID or PAID,
      // silently undoing a cancellation the school made deliberately.
      //
      // The route is ordinary, not exotic: a parent opens a checkout while the
      // invoice is ISSUED, the school then cancels it (wrong amount, duplicate
      // bill, the pupil left), and the parent completes payment on the page
      // still open in front of them. #255 stopped a checkout being STARTED
      // against a cancelled invoice; it cannot stop one already in flight.
      //
      // Refused rather than posted, for the reason the currency check gives
      // just above: refusing leaves the money unposted and recoverable by hand,
      // while posting is not, because nothing downstream revisits a settled
      // invoice. A DRAFT is refused for the same reason it can never be
      // charged in the first place — it is not a bill yet.
      if (inv.status !== "ISSUED" && inv.status !== "PARTIALLY_PAID") {
        return { kind: "invoice_not_open" as const, status: inv.status };
      }
      // AND THE RACE ANSWERS THE SAME WAY. The idempotency check above is read-then-write at
      // READ COMMITTED, which is not a guard: six simultaneous deliveries of one
      // signed webhook — the same reference on all six — each read nothing and
      // each inserted, posting 30,000,000 against a 5,000,000 invoice and
      // marking it PAID. The gateway retries a slow response, so overlapping
      // delivery is ordinary rather than exotic.
      //
      // `@@unique([invoiceId, reference])` now makes the second insert fail, and
      // it is converted to the SAME "duplicate" the guard returns — otherwise
      // the race would be observable as a different outcome (a 409 to a gateway
      // that would then retry it again).
      let paymentId: string;
      try {
        ({ id: paymentId } = await tx.payment.create({
          select: { id: true },
          data: {
            schoolId,
            invoiceId,
          amountMinor: input.creditMinor,
          method: input.method ?? "CARD",
          kind: "PAYMENT",
          status: "POSTED",
          reference: input.reference,
          platformFeeMinor: input.platformFeeMinor ?? 0,
          // Snapshot of WHERE this money landed. When the school has no
          // settlement subaccount the split has nowhere to go and the whole
          // charge sits in the platform's gateway balance — a debt, which
          // nothing recorded before this column existed. Read here rather than
          // derived later, because derived from current state it would silently
          // stop being owed the day the school registers a bank.
          settledToPlatform: await settledToPlatform(tx, schoolId, input.reference, input.splitTo),
            note: input.note,
            recordedById: inv.createdById,
          },
        }));
      } catch (e) {
        // P2002 on (invoiceId, reference) IS the duplicate the guard above is
        // for — the other delivery won. Same answer, same shape, so the race is
        // not observable as a different outcome.
        if ((e as { code?: string }).code === "P2002") return "duplicate" as const;
        throw e;
      }
      // THE ATTEMPT THIS SETTLES (stage 4), in the SAME transaction as the
      // payment: the reference is what the checkout was opened with, so the
      // attempt, the gateway event, the payment and its receipt now share one
      // id. Any rail that opened no attempt (a dedicated-account transfer,
      // mobile money) simply matches nothing here. A FAILED attempt is matched
      // too: init failing does not prove no checkout opened, and money that
      // arrives is the truth.
      // Apply its money to the invoice (stage 5) — the deferred trigger refuses
      // the commit of a POSTED payment that is not fully allocated.
      await allocatePayment(tx, { id: paymentId, schoolId, invoiceId, amountMinor: input.creditMinor, kind: "PAYMENT" }, inv.createdById);
      const attempts = await tx.paymentAttempt.updateMany({
        where: { reference: input.reference, status: { in: ["CREATED", "PENDING", "FAILED"] } },
        data: { status: "SUCCEEDED", paymentId, settledAt: new Date(), failureReason: null },
      });
      const paid = await netPaidMinor(tx, invoiceId);
      const status = invoiceStatusForNet(paid, inv.totalMinor);
      await tx.invoice.update({ where: { id: invoiceId }, data: { status } });
      await this.audit.record(
        {
          actorId: inv.createdById,
          action: "fee.payment.online",
          entity: "invoice",
          entityId: invoiceId,
          schoolId,
          // The reference IS the correlation id: the gateway event, the attempt
          // (when the checkout opened one) and this payment all carry it.
          metadata: { reference: input.reference, paymentId, attemptSettled: attempts.count > 0 },
        },
        tx,
      );
      const guardians = await tx.parentChild.findMany({
        where: { studentId: inv.studentId },
        select: { parentId: true },
      });
      // OVERPAYMENT detection: two guardians can legitimately race to pay the
      // same invoice — both charges succeed at the gateway. The ledger records
      // it honestly; finance must be TOLD so the excess is refunded promptly.
      let financeRecipients: string[] = [];
      if (paid > inv.totalMinor) {
        const finance = await tx.userRole.findMany({
          // The finance office — it left out the principal here alone.
          where: { role: { name: { in: FINANCE_ROLES } } },
          select: { userId: true },
          distinct: ["userId"],
        });
        financeRecipients = [...new Set([...finance.map((f: { userId: string }) => f.userId), inv.createdById])];
      }
      return {
        invoiceRef: inv.reference,
        currency: inv.currency,
        balanceAfter: inv.totalMinor - paid,
        overpaidMinor: Math.max(0, paid - inv.totalMinor),
        financeRecipients,
        recipients: [
          ...new Set([
            ...guardians.map((g: { parentId: string }) => g.parentId),
            inv.studentId,
            ...(input.payerId ? [input.payerId] : []),
          ]),
        ],
      };
    });

    if (receipt === "invoice_missing") return "invoice_missing";
    if (receipt === "duplicate") return "duplicate";
    if (receipt === "currency_mismatch") {
      await this.refuse(
        input,
        `charge in ${input.currency} against invoice ${input.invoiceId} — currency mismatch`,
        "A payment could not be applied (currency mismatch)",
      );
      return "currency_mismatch";
    }
    if (typeof receipt === "object" && "kind" in receipt && receipt.kind === "invoice_not_open") {
      await this.refuse(
        input,
        `invoice ${input.invoiceId} is ${String(receipt.status)}, not open for payment`,
        // Defensive `String(...)`: this path must never be the thing that
        // THROWS. A settlement that crashes leaves the gateway retrying and
        // nobody told, which is strictly worse than the refusal it was trying
        // to report.
        `A payment arrived for an invoice that is ${String(receipt.status ?? "not open").toLowerCase()}`,
      );
      return "invoice_not_open";
    }

    // Receipt AFTER the committed write — a notification failure never undoes
    // a recorded payment. Every online payment gets one, partial or full.
    // formatMoney asks the CURRENCY how many decimals it has. The old
    // `minor / 100` under a hard-coded en-NG printed a CFA-franc receipt at a
    // HUNDREDTH of its value — the same divide-by-100 bug the currency work
    // removed platform-wide, still live on the one path every payer sees.
    const fmt = (minor: number) => formatMoney(minor, receipt.currency);
    const balanceLine =
      receipt.balanceAfter <= 0
        ? "The invoice is now fully paid. Thank you."
        : `Outstanding balance: ${fmt(receipt.balanceAfter)}.`;
    for (const recipientId of receipt.recipients) {
      try {
        await this.notifications.enqueue(
          { schoolId, userId: recipientId },
          {
            recipientId,
            type: "PAYMENT_RECEIVED",
            title: "Payment receipt — successful",
            body: `We received ${fmt(input.chargedMinor)} by card on invoice ${receipt.invoiceRef} (ref ${input.reference}). ${balanceLine}`,
            data: { invoiceId, reference: input.reference, amountMinor: input.chargedMinor },
            channels: ["EMAIL"],
          },
        );
      } catch {
        // best-effort per recipient
      }
    }
    if (receipt.overpaidMinor > 0) {
      for (const recipientId of receipt.financeRecipients) {
        try {
          await this.notifications.enqueue(
            { schoolId, userId: recipientId },
            {
              recipientId,
              type: "BILLING",
              title: "Overpayment on an invoice — refund due",
              body: `Invoice ${receipt.invoiceRef} is overpaid by ${fmt(receipt.overpaidMinor)} (likely two payers paying at once, ref ${input.reference}). Record a refund of the excess from the invoice page.`,
              data: { invoiceId, overpaidMinor: receipt.overpaidMinor },
              channels: ["EMAIL"],
            },
          );
        } catch {
          // best-effort per recipient
        }
      }
    }
    return "posted";
  }

  /**
   * Post ONE charge across the bills its checkout covered (stage 8b), in the
   * caller's transaction — the same guards as one bill, applied to all of them:
   * every bill locked (in id order, the order every multi-invoice writer takes),
   * the currency checked against each, a duplicate recognised on ANY of them
   * (so a retry that finds a different first bill open cannot post twice), and
   * only bills still OPEN take money. It is spread by the one rule
   * (`planAllocation`) in the order the payer chose, each bill taking at most
   * what it still owes; what is left — a bill paid meanwhile by somebody else —
   * stays on the first open bill as an overpayment and finance is told, exactly
   * as for one bill. A bill cancelled since the checkout opened takes nothing
   * and keeps its status.
   */
  private async postAcross(tx: TenantTx, input: OnlinePaymentInput, covers: string[]) {
    const { schoolId } = input;
    await lockInvoices(tx, covers);
    const found = await tx.invoice.findMany({ where: { id: { in: covers } } });
    if (found.length !== new Set(covers).size) return "invoice_missing" as const;
    if (found.some((i) => i.currency !== input.currency)) return "currency_mismatch" as const;
    const already = await tx.payment.findFirst({ where: { reference: input.reference, invoiceId: { in: covers } }, select: { id: true } });
    if (already) return "duplicate" as const;
    const byId = new Map(found.map((i) => [i.id, i]));
    const open = covers.map((id) => byId.get(id)!).filter((i) => i.status === "ISSUED" || i.status === "PARTIALLY_PAID");
    if (open.length === 0) return { kind: "invoice_not_open" as const, status: byId.get(input.invoiceId)?.status ?? "CLOSED" };
    const paidBefore = await netPaidByInvoice(tx, { invoiceId: { in: open.map((i) => i.id) } });
    const plan = planAllocation(
      open.map((i) => ({ id: i.id, dueDate: i.dueDate, createdAt: i.createdAt, outstandingMinor: i.totalMinor - (paidBefore.get(i.id) ?? 0) })),
      input.creditMinor,
      open.map((i) => i.id),
    );
    const named = open[0];
    const lines = [...plan.lines];
    if (plan.excessMinor > 0) {
      const onNamed = lines.find((l) => l.invoiceId === named.id);
      if (onNamed) onNamed.amountMinor += plan.excessMinor;
      else lines.unshift({ invoiceId: named.id, amountMinor: plan.excessMinor });
    }
    let paymentId: string;
    try {
      ({ id: paymentId } = await tx.payment.create({
        select: { id: true },
        data: {
          schoolId,
          invoiceId: named.id,
          amountMinor: input.creditMinor,
          method: input.method ?? "CARD",
          kind: "PAYMENT",
          status: "POSTED",
          reference: input.reference,
          platformFeeMinor: input.platformFeeMinor ?? 0,
          settledToPlatform: await settledToPlatform(tx, schoolId, input.reference, input.splitTo),
          note: input.note,
          recordedById: named.createdById,
        },
      }));
    } catch (e) {
      if ((e as { code?: string }).code === "P2002") return "duplicate" as const;
      throw e;
    }
    await allocatePayment(tx, { id: paymentId, schoolId, invoiceId: named.id, amountMinor: input.creditMinor, kind: "PAYMENT" }, named.createdById, {
      lines,
      reason: `one online checkout across ${open.length} bills`,
    });
    const attempts = await tx.paymentAttempt.updateMany({
      where: { reference: input.reference, status: { in: ["CREATED", "PENDING", "FAILED"] } },
      data: { status: "SUCCEEDED", paymentId, settledAt: new Date(), failureReason: null },
    });
    const touched = lines.map((l) => byId.get(l.invoiceId)!);
    const paidAfter = await netPaidByInvoice(tx, { invoiceId: { in: open.map((i) => i.id) } });
    for (const inv of touched) {
      await tx.invoice.update({ where: { id: inv.id }, data: { status: invoiceStatusForNet(paidAfter.get(inv.id) ?? 0, inv.totalMinor) } });
    }
    await this.audit.record(
      {
        actorId: named.createdById,
        action: "fee.payment.online",
        entity: "invoice",
        entityId: named.id,
        schoolId,
        metadata: { reference: input.reference, paymentId, attemptSettled: attempts.count > 0, across: lines.map((l) => ({ invoiceId: l.invoiceId, amountMinor: l.amountMinor })), skipped: covers.filter((id) => !open.some((o) => o.id === id)) },
      },
      tx,
    );
    const students = [...new Set(found.map((i) => i.studentId))];
    const guardians = await tx.parentChild.findMany({ where: { studentId: { in: students } }, select: { parentId: true } });
    let financeRecipients: string[] = [];
    if (plan.excessMinor > 0) {
      const finance = await tx.userRole.findMany({ where: { role: { name: { in: FINANCE_ROLES } } }, select: { userId: true }, distinct: ["userId"] });
      financeRecipients = [...new Set([...finance.map((f: { userId: string }) => f.userId), named.createdById])];
    }
    return {
      invoiceRef: touched.map((i) => i.reference).join(", "),
      currency: named.currency,
      balanceAfter: open.reduce((n, i) => n + Math.max(0, i.totalMinor - (paidAfter.get(i.id) ?? 0)), 0),
      overpaidMinor: plan.excessMinor,
      financeRecipients,
      recipients: [...new Set([...guardians.map((g: { parentId: string }) => g.parentId), ...students, ...(input.payerId ? [input.payerId] : [])])],
    };
  }

  /**
   * A settlement we are declining to post.
   *
   * Money reached a gateway and is not going onto the ledger, so somebody has
   * to reconcile it by hand — refund the payer, or re-issue the bill and take
   * it again. That was a `logger.error` and nothing else, which is the failure
   * this codebase keeps finding: recorded faithfully somewhere nobody reads.
   * Finance is TOLD, by name, on the same day.
   *
   * The alert says what arrived and what to do; it deliberately does not say
   * the payer is out of pocket in so many words, because whether they are
   * depends on the rail and finance is the one who can look.
   */
  private async refuse(input: OnlinePaymentInput, why: string, title: string): Promise<void> {
    this.logger.error(`settlement REFUSED ${input.reference}: ${why}. Payment NOT posted.`);
    try {
      // WHO to tell is a read; TELLING them is not. Enqueuing inside the
      // transaction held it open for one round-trip per recipient and nested a
      // second transaction inside it — each enqueue opens its own — for no
      // benefit, since a notification commits separately and cannot be rolled
      // back with this one anyway.
      const staff = (await this.db.runAsTenantReadOnly(
        { schoolId: input.schoolId, userId: SYSTEM_ACTOR_ID },
        (tx) =>
          tx.userRole.findMany({
            where: { role: { name: { in: FINANCE_ROLES } } },
            select: { userId: true },
            distinct: ["userId"],
          }),
      )) as Array<{ userId: string }>;
      for (const s of staff) {
        await this.notifications.enqueue(
          { schoolId: input.schoolId, userId: SYSTEM_ACTOR_ID },
          {
            recipientId: s.userId,
            type: "OPERATOR_ALERT",
            title,
            body: `Reference ${input.reference}: ${why}. The payment was NOT recorded — check the gateway and either refund it or re-issue the bill.`,
            data: { invoiceId: input.invoiceId, reference: input.reference },
          },
        );
      }
    } catch (e) {
      // An alert that fails must not turn a refusal into a crash — the log line
      // above is still the record of last resort.
      this.logger.error(`could not alert finance about ${input.reference}: ${String(e).slice(0, 120)}`);
    }
  }

}
