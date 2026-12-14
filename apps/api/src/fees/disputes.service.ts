// =============================================================================
// DisputesService — gateway chargeback/dispute ingestion, alerts and tracking
// =============================================================================
// Before this, BOTH gateway webhooks silently discarded dispute events — a
// chargeback would only ever be discovered by someone reading a gateway
// dashboard, usually after the evidence deadline had passed. Now both gateways
// feed ONE normalized ingestion path into the tenant-scoped payment_dispute
// table:
//   - Paystack `charge.dispute.create|remind|resolve` (NGN: parent->school
//     invoice charges AND school->platform subscription charges) — tenant from
//     the disputed transaction's own metadata; resolution "declined" => WON.
//   - Stripe `charge.dispute.created|updated|closed` (USD: platform
//     subscription charges) — the event carries only a charge id, so the
//     charge is fetched and its metadata (stamped onto the PaymentIntent at
//     checkout) identifies the school/kind/reference; status "won"/"lost"
//     maps directly.
// Alerts: school finance (accountant/school_admin/principal) on open/remind/
// resolve with the evidence deadline; when the disputed money is PLATFORM
// revenue (metadata.kind === "subscription") the platform owner is alerted
// immediately too — and independently, DISPUTE_ALERT_THRESHOLD disputes per
// school inside DISPUTE_ALERT_WINDOW_DAYS escalates an OPERATOR_ALERT
// (a climbing dispute rate risks gateway suspension of the whole account).
// Staff record their evidence response in-system (respond, fee.manage); the
// actual evidence upload happens on the gateway dashboard — this row is the
// record, deadline tracker and alert anchor. Disputes are financial records:
// the RLS grants no DELETE (rls/78).
// SECURITY: the webhook path resolves the tenant from metadata WE stamped at
// charge init — never from anything the disputing bank controls; an
// unresolvable event is logged and dropped, never guessed.
// =============================================================================

import { familyNoticeFor } from "./bill-facts";
import { BadRequestException, Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { FINANCE_OFFICE_ROLES } from "@sms/types";
import { DISPUTE_ALERT_THRESHOLD, DISPUTE_ALERT_WINDOW_DAYS, formatMoney, schoolDateString } from "@sms/types";
import type { DisputeStatus, PaymentDisputeDto, PaymentDisputePageDto } from "@sms/types";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
  type TenantTx,
} from "../integrity/integrity.foundation";
import { SYSTEM_ACTOR_ID } from "../billing/billing.constants";
import { NotificationService } from "../notifications/notification.service";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import type { PaystackEvent } from "../payments/paystack.service";
import { StripeService, type StripeEvent } from "../payments/stripe.service";
import { verifiedInvoiceCharge } from "../payments/checkout-seal";
import { SchoolRegionService } from "../foundation/school-region.service";
import { reverseChargebackInTx, type ChargebackReversal } from "./chargeback";
import { likeLiteral } from "../common/like-literal";

import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
/** Roles alerted in-school when a dispute opens/updates/resolves. */
// The finance office — the ONE shared definition (@sms/types).
const FINANCE_ROLES: string[] = [...FINANCE_OFFICE_ROLES];

/** One dispute event, gateway-normalized. */
interface NormalizedDispute {
  schoolId: string;
  /** Gateway dispute id — the idempotency/update key. */
  disputeId: string;
  /** Our charge reference (or the gateway charge id when unmapped). */
  reference: string;
  amountMinor: number;
  currency: string;
  category: string | null;
  gatewayStatus: string | null;
  dueAt: Date | null;
  /** Look the reference up in the fees payment ledger (Paystack invoice charges). */
  linkPayment: boolean;
  /** The disputed money is PLATFORM revenue (subscription) — owner alerted on open. */
  platformCharge: boolean;
}

type DisputeRow = {
  id: string;
  gatewayDisputeId: string;
  transactionReference: string;
  paymentId: string | null;
  invoiceId: string | null;
  amountMinor: number;
  currency: string;
  category: string | null;
  status: string;
  gatewayStatus: string | null;
  dueAt: Date | null;
  responseNote: string | null;
  respondedAt: Date | null;
  resolution: string | null;
  resolvedAt: Date | null;
  reversalPaymentId: string | null;
  reversedMinor: number | null;
  reversedAt: Date | null;
  createdAt: Date;
};

/** One screen of disputes. A record is paged, never truncated. */
const DISPUTE_PAGE_SIZE = 50;

interface DisputeListOpts {
  status?: DisputeStatus;
  /** Matches either reference the row carries. */
  q?: string;
  page?: number;
}

@Injectable()
export class DisputesService {
  private readonly logger = new Logger("Disputes");

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly notifications: NotificationService,
    private readonly privileged: PrivilegedDatabaseService,
    private readonly stripe: StripeService,
    private readonly region: SchoolRegionService,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  private toDto(d: DisputeRow): PaymentDisputeDto {
    return {
      id: d.id,
      gatewayDisputeId: d.gatewayDisputeId,
      transactionReference: d.transactionReference,
      paymentId: d.paymentId,
      invoiceId: d.invoiceId,
      amountMinor: d.amountMinor,
      currency: d.currency,
      category: d.category,
      status: d.status as PaymentDisputeDto["status"],
      gatewayStatus: d.gatewayStatus,
      dueAt: d.dueAt,
      responseNote: d.responseNote,
      respondedAt: d.respondedAt,
      resolution: d.resolution,
      resolvedAt: d.resolvedAt,
      reversalPaymentId: d.reversalPaymentId,
      reversedMinor: d.reversedMinor,
      reversedAt: d.reversedAt,
      createdAt: d.createdAt,
    };
  }

  // ---------------------------------------------------------------------------
  // Paystack ingestion (dispatched by PaymentGatewayService.handleWebhook)
  // ---------------------------------------------------------------------------

  @RunsPrivileged()
  async applyDisputeEvent(event: PaystackEvent): Promise<{ ok: boolean }> {
    const disputeId = event.data.id != null ? String(event.data.id) : null;
    const reference = event.data.transaction?.reference ?? null;
    if (!disputeId || !reference) return { ok: true }; // malformed — nothing to anchor on
    const tx = event.data.transaction as
      | { metadata?: Record<string, unknown> | null; amount?: number; currency?: string }
      | undefined;
    const resolved = await this.resolvePaystackSchoolId(tx?.metadata ?? null, reference, tx);
    const schoolId = resolved?.schoolId ?? null;
    if (!schoolId) {
      // REFUSED, NOT DROPPED. A chargeback is money the provider has taken back,
      // and this answered `{ ok: true }` after a log line: the inbox recorded it
      // PROCESSED and nobody was ever shown a dispute nobody could attribute.
      // It is still never guessed onto a school (payer-written metadata can name
      // any school — F3); thrown, it waits FAILED in /operator/gateway-events
      // with this reason, which is where an operator can see it and decide.
      throw new Error(`dispute ${disputeId}: no school can be resolved for reference ${reference} — not filed; investigate, then replay`);
    }
    const amount = event.data.amount ?? event.data.transaction?.amount ?? 0;
    const n: NormalizedDispute = {
      schoolId,
      disputeId,
      reference,
      amountMinor: typeof amount === "number" && Number.isFinite(amount) ? amount : 0,
      currency: event.data.currency ?? "NGN",
      category: event.data.category ?? null,
      gatewayStatus: event.data.status ?? null,
      dueAt: event.data.due_at ? new Date(event.data.due_at) : null,
      // From OUR records, not the metadata: which ledger the reference is on.
      linkPayment: resolved?.kind !== "subscription",
      platformCharge: resolved?.kind === "subscription",
    };
    if (event.event === "charge.dispute.resolve") {
      // Paystack resolutions: "declined" = the bank REJECTED the dispute (we
      // keep the money — WON); merchant-/auto-accepted = clawed back — LOST.
      const resolution = event.data.resolution ?? null;
      return this.ingestResolution(n, resolution === "declined", resolution);
    }
    return this.ingestOpenOrRefresh(n, { notify: true, remind: event.event === "charge.dispute.remind" });
  }

  /**
   * Which school a disputed Paystack charge belongs to — from OUR OWN RECORDS.
   *
   * SECURITY (finding F3 sibling): this read `metadata.schoolId` first, and a
   * Paystack charge's metadata can be written by anybody holding the public
   * key. A real charge opened that way and then disputed filed a dispute — and
   * finance alerts, and the gateway-suspension escalation — against whichever
   * school it named. The reference is the gateway's own, so it is looked up on
   * every ledger a Paystack reference can land on (privileged, cross-tenant —
   * the tenant is what we are trying to find). Metadata is used only when it
   * carries a VALID SEAL (a charge we opened that never reached a ledger, e.g.
   * one settlement refused). Anything else is dropped, loudly.
   */
  private async resolvePaystackSchoolId(
    meta: Record<string, unknown> | null,
    reference: string,
    charge?: { amount?: number; currency?: string },
  ): Promise<{ schoolId: string; kind: "invoice" | "subscription" | "other" } | null> {
    const client = this.privileged.client;
    if (client) {
      const pay = await client.payment.findFirst({ where: { reference }, select: { schoolId: true } });
      if (pay) return { schoolId: pay.schoolId, kind: "invoice" };
      const sub = await client.platformSubscriptionPayment.findFirst({ where: { reference }, select: { schoolId: true } });
      if (sub) return { schoolId: sub.schoolId, kind: "subscription" };
      const credit = await client.studentCreditEntry.findFirst({ where: { reference }, select: { schoolId: true } });
      if (credit) return { schoolId: credit.schoolId, kind: "other" };
      const msg = await client.messageCreditEntry.findFirst({ where: { reference }, select: { schoolId: true } });
      if (msg) return { schoolId: msg.schoolId, kind: "other" };
      const adm = await client.admissionApplication.findFirst({ where: { formFeeRef: reference }, select: { schoolId: true } });
      if (adm) return { schoolId: adm.schoolId, kind: "other" };
    }
    const sealed =
      charge && typeof charge.amount === "number"
        ? verifiedInvoiceCharge(meta, { reference, amountMinor: charge.amount, currency: charge.currency })
        : null;
    return sealed ? { schoolId: sealed.schoolId, kind: "invoice" } : null;
  }

  // ---------------------------------------------------------------------------
  // Stripe ingestion (dispatched by BillingController's stripe webhook)
  // ---------------------------------------------------------------------------

  @RunsPrivileged()
  async applyStripeDisputeEvent(event: StripeEvent): Promise<{ ok: boolean }> {
    const obj = event.data.object;
    const disputeId = obj.id ?? null;
    if (!disputeId) return { ok: true };
    // The dispute event carries only the charge id — the charge's metadata
    // (stamped onto the PaymentIntent at checkout) identifies the school.
    const charge = obj.charge ? await this.stripe.getCharge(obj.charge) : null;
    const meta = { ...(charge?.metadata ?? {}), ...(obj.metadata ?? {}) } as {
      schoolId?: string;
      kind?: string;
      reference?: string;
    };
    if (!meta.schoolId) {
      // Refused, not dropped — see `applyDisputeEvent`: never guessed onto a
      // school, but left FAILED in the operator's inbox rather than PROCESSED.
      throw new Error(`stripe dispute ${disputeId}: no schoolId metadata on charge ${obj.charge ?? "?"} — not filed; investigate, then replay`);
    }
    const n: NormalizedDispute = {
      schoolId: meta.schoolId,
      disputeId,
      reference: meta.reference ?? obj.charge ?? disputeId,
      amountMinor: obj.amount ?? charge?.amount ?? 0,
      currency: (obj.currency ?? charge?.currency ?? "usd").toUpperCase(),
      category: obj.reason ?? null,
      gatewayStatus: obj.status ?? null,
      dueAt: obj.evidence_details?.due_by ? new Date(obj.evidence_details.due_by * 1000) : null,
      // Stripe serves platform subscriptions only today; keep it metadata-
      // driven so a future Stripe fees flow inherits the right posture.
      linkPayment: meta.kind !== "subscription",
      platformCharge: meta.kind === "subscription",
    };
    if (event.type === "charge.dispute.closed") {
      return this.ingestResolution(n, obj.status === "won", obj.status ?? null);
    }
    // created -> notify; updated -> refresh silently (Stripe fires updated on
    // every evidence/status touch — re-alerting each one would be noise).
    return this.ingestOpenOrRefresh(n, { notify: event.type === "charge.dispute.created", remind: false });
  }

  // ---------------------------------------------------------------------------
  // Normalized ingestion (shared by both gateways)
  // ---------------------------------------------------------------------------

  private async ingestOpenOrRefresh(
    n: NormalizedDispute,
    opts: { notify: boolean; remind: boolean },
  ): Promise<{ ok: boolean }> {
    const outcome = await this.db.runAsTenant({ schoolId: n.schoolId, userId: SYSTEM_ACTOR_ID }, async (tx) => {
      const payment = n.linkPayment
        ? await tx.payment.findFirst({
            where: { reference: n.reference },
            select: {
              id: true,
              invoiceId: true,
              recordedById: true,
              invoice: { select: { reference: true, createdById: true } },
            },
          })
        : null;
      const existing = await tx.paymentDispute.findFirst({ where: { gatewayDisputeId: n.disputeId } });
      let created = false;
      if (!existing) {
        await tx.paymentDispute.create({
          data: {
            schoolId: n.schoolId,
            gatewayDisputeId: n.disputeId,
            transactionReference: n.reference,
            paymentId: payment?.id ?? null,
            invoiceId: payment?.invoiceId ?? null,
            amountMinor: n.amountMinor,
            currency: n.currency,
            category: n.category,
            gatewayStatus: n.gatewayStatus,
            dueAt: n.dueAt,
          },
        });
        created = true;
      } else {
        // Webhook retry / remind / update: refresh the gateway view of the
        // row — never a second row (gatewayDisputeId is the idempotency key).
        await tx.paymentDispute.update({
          where: { id: existing.id },
          data: { gatewayStatus: n.gatewayStatus ?? existing.gatewayStatus, dueAt: n.dueAt ?? existing.dueAt },
        });
      }
      // Audit needs a REAL user as actor (FK): the disputed payment's recorder,
      // falling back to the invoice's creator. An unmatched reference has
      // neither — the dispute row itself is still the durable record.
      const actorId = payment?.recordedById ?? payment?.invoice?.createdById;
      if (actorId && created) {
        await this.audit.record(
          {
            actorId,
            action: "fee.dispute.opened",
            entity: "payment_dispute",
            entityId: n.disputeId,
            schoolId: n.schoolId,
            metadata: { reference: n.reference, amountMinor: n.amountMinor },
          },
          tx,
        );
      }
      const windowStart = new Date(Date.now() - DISPUTE_ALERT_WINDOW_DAYS * 86_400_000);
      const recentCount = created ? await tx.paymentDispute.count({ where: { createdAt: { gte: windowStart } } }) : 0;
      return {
        created,
        invoiceRef: payment?.invoice?.reference ?? null,
        recipients: await this.financeRecipients(tx),
        recentCount,
      };
    });

    // Alerts AFTER the committed write — a notification failure never loses the
    // dispute record. A retried create (row already there) re-alerts nobody;
    // a remind re-alerts deliberately (the gateway is telling us time is short).
    const notify = (outcome.created && opts.notify) || opts.remind;
    if (notify) {
      const amount = this.formatAmount(n.amountMinor, n.currency);
      // THE SCHOOL'S DAY, not the server's. `dueAt` is a real instant from the
      // gateway, and this deadline is the whole point of the notice — an
      // unanswered dispute is lost by default. Read in UTC, a school west of it
      // is told a day LATER than the deadline actually falls, which is the
      // direction that loses the money. The disputes screen renders the same
      // field in the school's zone, so the two would otherwise disagree.
      const tz = (await this.region.forSchool(n.schoolId)).timezone;
      const deadline = n.dueAt ? ` Evidence deadline: ${schoolDateString(tz, n.dueAt)}.` : "";
      const what = n.platformCharge
        ? `the school's ${amount} subscription payment`
        : `a ${amount} card payment${outcome.invoiceRef ? ` on invoice ${outcome.invoiceRef}` : ""}`;
      const title = outcome.created
        ? "Chargeback dispute opened — response required"
        : "Chargeback dispute reminder — deadline approaching";
      const body = `The payer's bank is disputing ${what} (ref ${n.reference}).${deadline} Record your response under Fees → Disputes and submit evidence on the gateway dashboard — an unanswered dispute is lost by default.`;
      await this.notifyRecipients(n.schoolId, outcome.recipients, title, body, {
        disputeId: n.disputeId,
        reference: n.reference,
      });
    }
    // Platform revenue disputed: the owner hears about it immediately — this is
    // the platform's money and the platform's merchant account on the line.
    if (outcome.created && n.platformCharge) {
      await this.notifyOwners(
        `Subscription payment disputed (${this.formatAmount(n.amountMinor, n.currency)})`,
        `A school's subscription charge (ref ${n.reference}) is being disputed by their bank.${
          // Labelled UTC deliberately: the owner watches every tenant, and a
          // deadline silently rendered in each school's own zone cannot be
          // compared down a list. Same call as the operator console's clock.
          n.dueAt ? ` Evidence deadline: ${n.dueAt.toISOString().slice(0, 10)} (UTC).` : ""
        } Respond on the gateway dashboard; review the school's standing in the operator console.`,
        { schoolId: n.schoolId, disputeId: n.disputeId, reference: n.reference },
      );
    }
    if (outcome.created && outcome.recentCount >= DISPUTE_ALERT_THRESHOLD) {
      await this.alertDisputeRate(n.schoolId, outcome.recentCount);
    }
    return { ok: true };
  }

  private async ingestResolution(
    n: NormalizedDispute,
    won: boolean,
    resolution: string | null,
  ): Promise<{ ok: boolean }> {
    const outcome = await this.db.runAsTenant({ schoolId: n.schoolId, userId: SYSTEM_ACTOR_ID }, async (tx) => {
      const existing = await tx.paymentDispute.findFirst({ where: { gatewayDisputeId: n.disputeId } });
      const payment = n.linkPayment
        ? await tx.payment.findFirst({
            where: { reference: n.reference },
            select: {
              id: true,
              invoiceId: true,
              recordedById: true,
              invoice: { select: { reference: true, createdById: true } },
            },
          })
        : null;
      // ALREADY TAKEN OFF THE BILLS: the outcome stands. A retried "lost"
      // changes nothing; a later "won" cannot be applied by flipping the row —
      // the ledger already says the money went — so finance is told instead.
      if (existing?.reversalPaymentId) {
        if (won) this.logger.error(`dispute ${n.disputeId} resolved WON after it was reversed on the ledger — finance must record the money returned`);
        return { invoiceRef: payment?.invoice?.reference ?? null, recipients: await this.financeRecipients(tx), reversal: null, contradicted: won };
      }
      let row: { id: string; gatewayDisputeId: string; amountMinor: number; currency: string };
      if (existing) {
        row = await tx.paymentDispute.update({
          where: { id: existing.id },
          data: {
            status: won ? "WON" : "LOST",
            gatewayStatus: n.gatewayStatus ?? existing.gatewayStatus,
            resolution,
            resolvedAt: new Date(),
            // A dispute opened before its payment could be matched learns it now.
            ...(existing.paymentId ? {} : { paymentId: payment?.id ?? null, invoiceId: payment?.invoiceId ?? null }),
          },
        });
      } else {
        // Resolve arriving without a create ever landing (e.g. webhook added
        // mid-dispute): record the terminal row anyway — history over silence.
        row = await tx.paymentDispute.create({
          data: {
            schoolId: n.schoolId,
            gatewayDisputeId: n.disputeId,
            transactionReference: n.reference,
            paymentId: payment?.id ?? null,
            invoiceId: payment?.invoiceId ?? null,
            amountMinor: n.amountMinor,
            currency: n.currency,
            category: n.category,
            status: won ? "WON" : "LOST",
            gatewayStatus: n.gatewayStatus,
            resolution,
            resolvedAt: new Date(),
          },
        });
      }
      const actorId = payment?.recordedById ?? payment?.invoice?.createdById;
      // LOST on a fee payment: the money has gone back to the payer, so the
      // ledger says so now, in this transaction (finance stage 7b).
      const reversal = !won && payment && actorId ? await reverseChargebackInTx(tx, { dispute: row, paymentId: payment.id, actorId }) : null;
      if (actorId) {
        await this.audit.record(
          {
            actorId,
            action: "fee.dispute.resolved",
            entity: "payment_dispute",
            entityId: n.disputeId,
            schoolId: n.schoolId,
            metadata: { reference: n.reference, resolution, won },
          },
          tx,
        );
        if (reversal) {
          await this.audit.record(
            {
              actorId,
              action: "fee.dispute.reversed",
              entity: "payment",
              entityId: payment!.id,
              schoolId: n.schoolId,
              metadata: {
                disputeId: n.disputeId,
                reversalPaymentId: reversal.reversalPaymentId,
                reversedMinor: reversal.reversedMinor,
                unplacedMinor: reversal.unplacedMinor,
                lines: reversal.lines,
                receiptVoided: reversal.receiptVoided,
                refundsCancelled: reversal.refundsCancelled,
              },
            },
            tx,
          );
        }
      }
      return {
        invoiceRef: payment?.invoice?.reference ?? null,
        recipients: await this.financeRecipients(tx),
        reversal,
        contradicted: false,
        studentId: payment ? (await tx.invoice.findFirst({ where: { id: payment.invoiceId }, select: { studentId: true } }))?.studentId ?? null : null,
      };
    });

    if (outcome.contradicted) {
      await this.notifyRecipients(
        n.schoolId,
        outcome.recipients,
        "Chargeback dispute WON after the money was taken off the bills",
        `The dispute on ref ${n.reference} was reported WON, after it had been reported lost and the money taken off the bills. The ledger is unchanged — confirm with the gateway whether the money came back, and if so record it as a payment.`,
        { disputeId: n.disputeId, reference: n.reference },
      );
      return { ok: true };
    }

    const amount = this.formatAmount(n.amountMinor, n.currency);
    const what = n.platformCharge
      ? `the ${amount} subscription payment`
      : `the ${amount} payment${outcome.invoiceRef ? ` (invoice ${outcome.invoiceRef})` : ""}`;
    const title = won ? "Chargeback dispute WON" : "Chargeback dispute LOST — funds clawed back";
    const body = won
      ? `The dispute on ${what} (ref ${n.reference}) was rejected by the bank. The payment stands — no action needed.`
      : n.platformCharge
        ? `The dispute on ${what} (ref ${n.reference}) was resolved against the merchant; the gateway will deduct the amount. The school's subscription standing may need operator review.`
        : this.lostBody(what, n, outcome.reversal);
    await this.notifyRecipients(n.schoolId, outcome.recipients, title, body, {
      disputeId: n.disputeId,
      reference: n.reference,
      won,
    });
    // The family: their bank returned the money, so the bill is owed again —
    // said plainly, before a reminder arrives that would otherwise make no sense.
    if (!won && outcome.reversal && outcome.reversal.reversedMinor > 0 && outcome.studentId) {
      await this.tellFamilyReversed(n.schoolId, outcome.studentId, outcome.reversal, n.currency);
    }
    if (n.platformCharge) {
      await this.notifyOwners(`Subscription dispute ${won ? "WON" : "LOST"} (${amount})`, body, {
        schoolId: n.schoolId,
        disputeId: n.disputeId,
        won,
      });
    }
    return { ok: true };
  }

  /** What finance is told about a lost fee dispute: what the ledger now says. */
  private lostBody(what: string, n: NormalizedDispute, reversal: ChargebackReversal | null): string {
    const head = `The dispute on ${what} (ref ${n.reference}) was resolved against the school; the gateway takes the amount from settlement.`;
    if (!reversal || reversal.reversedMinor === 0) {
      return `${head} It could NOT be taken off any bill (the payment was not matched, or its money had already been refunded or moved to credit) — review it under Fees → Disputes; nothing was changed on the ledger.`;
    }
    const where = reversal.lines.map((l) => `${this.formatAmount(l.amountMinor, n.currency)} off ${l.reference}`).join(", ");
    return (
      `${head} The ledger now says so: ${where}, and those bills are owed again.` +
      (reversal.receiptVoided ? ` Receipt ${reversal.receiptVoided} is voided.` : "") +
      (reversal.refundsCancelled.length ? ` Refund ${reversal.refundsCancelled.join(", ")} of this payment was cancelled — the bank has already returned the money.` : "") +
      (reversal.unplacedMinor > 0 ? ` ${this.formatAmount(reversal.unplacedMinor, n.currency)} could not be taken off a bill (already refunded or in credit) — review it.` : "")
    );
  }

  private async tellFamilyReversed(schoolId: string, studentId: string, reversal: ChargebackReversal, currency: string): Promise<void> {
    try {
      const recipients = await this.db.runAsTenantReadOnly({ schoolId, userId: SYSTEM_ACTOR_ID }, async (tx) => {
        const g = await tx.parentChild.findMany({ where: { studentId }, select: { parentId: true } });
        return [...new Set([...g.map((x) => x.parentId), studentId])];
      });
      const where = reversal.lines.map((l) => l.reference).join(", ");
      const msg = await familyNoticeFor(
        this.db, { schoolId, userId: SYSTEM_ACTOR_ID }, { references: reversal.lines.map((l) => l.reference) },
        "A card payment was reversed by your bank",
        `After a chargeback, your bank returned ${this.formatAmount(reversal.reversedMinor, currency)} to your card, so ${where} ${reversal.lines.length > 1 ? "are" : "is"} owed again. Contact the school's finance office if you did not expect this.`,
        (m, c) => this.formatAmount(m, c),
        { showDue: false },
      );
      await this.notifications.enqueueMany({ schoolId, userId: SYSTEM_ACTOR_ID }, recipients, {
        // PAYMENT_REVERSED, not BILLING: BILLING is the school's own subscription
        // to the platform, so a family's chargeback notice was filed (and
        // mutable) as a platform-billing message (stage 8e). This one cannot be
        // muted — it says a paid bill is owed again.
        type: "PAYMENT_REVERSED",
        ...msg,
        data: { reversalPaymentId: reversal.reversalPaymentId },
        channels: ["EMAIL"],
      });
    } catch (err) {
      this.logger.error(`chargeback notice to family failed: ${(err as Error).message}`);
    }
  }

  private async financeRecipients(tx: TenantTx): Promise<string[]> {
    const staff = await tx.userRole.findMany({
      where: { role: { name: { in: FINANCE_ROLES } } },
      select: { userId: true },
      distinct: ["userId"],
    });
    return staff.map((s: { userId: string }) => s.userId);
  }

  private formatAmount(minor: number, currency: string): string {
    try {
      return formatMoney(minor, currency);
    } catch {
      return formatMoney(minor, currency);
    }
  }

  /** Best-effort per recipient — an alert failure never fails the webhook. */
  private async notifyRecipients(
    schoolId: string,
    recipients: string[],
    title: string,
    body: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    for (const recipientId of recipients) {
      try {
        await this.notifications.enqueue(
          { schoolId, userId: recipientId },
          { recipientId, type: "BILLING", title, body, data, channels: ["EMAIL"] },
        );
      } catch {
        // best-effort per recipient
      }
    }
  }

  /** OPERATOR_ALERT to every super_admin (cross-tenant, so it needs the
   *  privileged client — mirrors the dunning digest; silently skipped when
   *  unset). Best-effort: never fails the webhook. */
  private async notifyOwners(title: string, body: string, data: Record<string, unknown>): Promise<void> {
    try {
      const client = this.privileged.client;
      if (!client) return;
      const owners = await client.user.findMany({
        where: { roles: { some: { role: { name: "super_admin" } } } },
        select: { id: true, schoolId: true },
      });
      for (const owner of owners) {
        await this.notifications.enqueue(
          { schoolId: owner.schoolId, userId: owner.id },
          { recipientId: owner.id, type: "OPERATOR_ALERT", title, body, data, channels: ["EMAIL"] },
        );
      }
    } catch (e) {
      this.logger.warn(`operator dispute alert failed: ${(e as Error).message}`);
    }
  }

  /** Dispute-rate threshold escalation (gateway-suspension risk). */
  private async alertDisputeRate(schoolId: string, recentCount: number): Promise<void> {
    const client = this.privileged.client;
    const school = client ? await client.school.findFirst({ where: { id: schoolId }, select: { name: true } }).catch(() => null) : null;
    await this.notifyOwners(
      `Chargeback alert: ${school?.name ?? schoolId} hit ${recentCount} disputes in ${DISPUTE_ALERT_WINDOW_DAYS} days`,
      `${school?.name ?? schoolId} has ${recentCount} payment disputes opened in the last ${DISPUTE_ALERT_WINDOW_DAYS} days (threshold ${DISPUTE_ALERT_THRESHOLD}). A climbing dispute rate risks the gateway suspending the merchant account — review the school's collections.`,
      { schoolId, recentCount },
    );
  }

  // ---------------------------------------------------------------------------
  // Staff surface (fee.manage)
  // ---------------------------------------------------------------------------

  /**
   * A page of this school's disputes, filtered IN SQL.
   *
   * The old shape was `take: 200` with no filter and no page, on a table whose
   * history is permanent by design (rls/78 grants no DELETE). Filtering the
   * result in memory — which is what the page did to count OPEN ones — still
   * only ever sees the rows that survived the cap, and since disputes are
   * ordered newest-first the ones it dropped were the OLDEST unanswered ones.
   * That is backwards: an OPEN dispute gets more urgent as it ages, and past
   * its evidence deadline it is lost by default.
   */
  async list(p: Principal, opts: DisputeListOpts = {}): Promise<PaymentDisputePageDto> {
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    const pageSize = DISPUTE_PAGE_SIZE;
    const needle = opts.q?.trim();
    const where = {
      ...(opts.status ? { status: opts.status } : {}),
      // A finance officer looks a dispute up by the reference the gateway gave
      // them, which may be either of the two the row carries.
      ...(needle
        ? {
            OR: [
              { transactionReference: { contains: likeLiteral(needle), mode: "insensitive" as const } },
              { gatewayDisputeId: { contains: likeLiteral(needle), mode: "insensitive" as const } },
            ],
          }
        : {}),
    };
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const [rows, total, openTotal] = await Promise.all([
        tx.paymentDispute.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
        tx.paymentDispute.count({ where }),
        // School-wide, NOT narrowed by the filter: the banner answers "is
        // anything waiting on us", which a search must not be able to change.
        tx.paymentDispute.count({ where: { status: "OPEN" } }),
      ]);
      return { items: rows.map((r: DisputeRow) => this.toDto(r)), total, page, pageSize, openTotal };
    });
  }

  async get(p: Principal, id: string): Promise<PaymentDisputeDto> {
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const row = await tx.paymentDispute.findFirst({ where: { id } });
      if (!row) throw new NotFoundException("Dispute not found"); // 404-not-403 (cross-tenant invisible)
      return this.toDto(row);
    });
  }

  /** Record the school's evidence response (the upload itself happens on the
   *  gateway dashboard — this is the in-system record + status move). */
  async respond(p: Principal, id: string, note: string): Promise<PaymentDisputeDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await tx.paymentDispute.findFirst({ where: { id } });
      if (!row) throw new NotFoundException("Dispute not found");
      if (row.status !== "OPEN") throw new BadRequestException("Only an open dispute can be responded to");
      const updated = await tx.paymentDispute.update({
        where: { id },
        data: { status: "RESPONDED", responseNote: note, respondedById: p.userId, respondedAt: new Date() },
      });
      await this.audit.record(
        {
          actorId: p.userId,
          action: "fee.dispute.respond",
          entity: "payment_dispute",
          entityId: row.gatewayDisputeId,
          schoolId: p.schoolId,
          metadata: { reference: row.transactionReference },
        },
        tx,
      );
      return this.toDto(updated);
    });
  }
}
