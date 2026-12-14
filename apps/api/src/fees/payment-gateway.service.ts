// =============================================================================
// PaymentGatewayService — online card payments via Paystack (parent -> school)
// =============================================================================
// initInvoicePayment starts a Paystack transaction for an invoice's balance and
// returns the hosted checkout URL. The single account-wide webhook is verified by
// PaystackService and dispatched HERE by `metadata.kind`: "subscription" events
// go to BillingService (school -> platform); everything else is an invoice
// charge. Requires PAYSTACK_SECRET_KEY + outbound network; UNSET => the feature is
// gracefully disabled (503 / no-op), never a crash.
//
// NOTE: not live-testable in an offline sandbox (it calls api.paystack.co); the
// disabled path and signature verification are testable.
// =============================================================================

import { mayStartPaymentFor, STAFF_CANNOT_START_PAYMENT } from "./payer";
import { billFacts, gatewayFields } from "./bill-facts";
import { payloadHash, paystackEventId } from "../payments/webhook-event-id";
import { netPaidMinor } from "./net-paid";
import { MoneyControlService } from "./money-control.service";
import { inFinanceOffice } from "@sms/types";
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, ServiceUnavailableException, Optional, Logger } from "@nestjs/common";

/** One checkout across a pupil's bills covers at most this many (stage 8b). */
export const MAX_BILLS_PER_CHECKOUT = 20;
/** Same bills, same order — an attempt's spread against the one asked for. */
function sameBills(stored: string[], asked: string[] | null): boolean {
  const a = asked ?? [];
  return stored.length === a.length && stored.every((id, i) => id === a[i]);
}
const OPENING_NOW = "A payment for this invoice is already being started — wait a moment, then try again";
import { PLATFORM_FEE_BEARERS, computePlatformFeeMinor, isPlatformFeeBearer,
  PAYMENT_CHANNELS,
  pickCardRail,
  paystackCountry,
  paystackSettlementBlocker,
} from "@sms/types";
import type { InvoicePayInitDto, PaymentAttemptDto, PlatformFeeBearer, SettlementAccountDto } from "@sms/types";
import { inFinanceReadScope } from "@sms/types";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
} from "../integrity/integrity.foundation";
import { BillingService } from "../billing/billing.service";
import { PaystackService, type PaystackEvent } from "../payments/paystack.service";
import { StripeService } from "../payments/stripe.service";
import { SchoolRegionService } from "../foundation/school-region.service";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import { NotificationService } from "../notifications/notification.service";
import { PlatformFeeService } from "../billing/platform-fee.service";
import { AdmissionsService } from "../admissions/admissions.service";
import { MessageCreditsService } from "../notifications/message-credits.service";
import { DisputesService } from "./disputes.service";
import { GatewayEventService } from "../payments/gateway-event.service";
import { InvoiceSettlementService } from "./settlement.service";
import { VirtualAccountsService, isDedicatedAccountCredit } from "./virtual-accounts.service";
import { PaymentPlansService } from "./payment-plans.service";
import { PaymentChannelService } from "../payments/payment-channel.service";
import { publicWebUrl } from "../common/public-url";
import { invoiceSealFields, sealCheckout, verifiedInvoiceCharge } from "../payments/checkout-seal";
import { heldByCurrencyInTx } from "./held-settlement";
import { CHECKOUT_REUSE_MS as ATTEMPT_REUSE_MS, CHECKOUT_STALE_OPENING_MS as STALE_OPENING_MS } from "../payments/checkout-attempt";
import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
// ^ One definition of how long a checkout is handed back, and when a CREATED one
//   is stale — shared with every other checkout (payments/checkout-attempt).

/** Compare account names forgivingly: banks return them upper-cased with
 *  inconsistent spacing and punctuation, and the school is confirming that they
 *  RECOGNISE the name, not transcribing it. */
function normaliseAccountName(name: string | null | undefined): string {
  return (name ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim();
}

@Injectable()
export class PaymentGatewayService {
  private readonly logger = new Logger("PaymentGateway");
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly paystack: PaystackService,
    private readonly billing: BillingService,
    private readonly privileged: PrivilegedDatabaseService,
    private readonly notifications: NotificationService,
    private readonly platformFees: PlatformFeeService,
    private readonly admissions: AdmissionsService,
    private readonly messageCredits: MessageCreditsService,
    private readonly disputes: DisputesService,
    private readonly gatewayEvents: GatewayEventService,
    private readonly settlement: InvoiceSettlementService,
    private readonly virtualAccounts: VirtualAccountsService,
    private readonly paymentPlans: PaymentPlansService,
    private readonly stripe: StripeService,
    // The school's country decides which bank list it sees and what shape its
    // account number is — see `settlementCountry`. @Global, so no module change.
    private readonly region: SchoolRegionService,
    // LAST and @Optional deliberately. DI always provides it in the running
    // app; being optional keeps every existing unit wiring compiling, and
    // absent it FAILS OPEN — a missing switchboard must never be the reason a
    // parent cannot pay. It gates a commercial choice, not a security boundary.
    @Optional() private readonly channels?: PaymentChannelService,
    // A settlement change is a money control (finding F21) — requested here,
    // applied on a second fee approver's approval. Absent, it fails closed.
    @Optional() private readonly moneyControl?: MoneyControlService,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  /** Start a hosted checkout for the invoice's outstanding balance — Paystack
   *  for NGN invoices (plus the platform take-rate), Stripe for USD ones
   *  (international schools; flat settlement, no split/take-rate). */
  /**
   * Can this invoice be paid online right now? Uses the invoice's OWN currency,
   * because that is what decides the rail — a school billing in XOF is a
   * different answer from one billing in naira, on the same platform, at the
   * same moment.
   *
   * 404 for an invoice the caller cannot see, matching every other read here.
   */
  async paymentAvailability(
    p: Principal,
    invoiceId: string,
  ): Promise<{ available: boolean; reason: string | null; payer: boolean }> {
    let payer = false;
    const currency = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const inv = await tx.invoice.findFirst({ where: { id: invoiceId }, select: { studentId: true, currency: true } });
      // 404 AND THE SAME MESSAGE FOR BOTH BRANCHES, which is what the rule
      // actually requires. The doc comment above this method already promised
      // "404 for an invoice the caller cannot see, matching every other read
      // here" — and thirteen sites in this module do exactly that, including one
      // forty lines below in this very file, with its own note explaining why.
      // These two were missed when that one was fixed.
      //
      // Two things were wrong and only one of them is the status. "Invoice not
      // found" carrying a 403, beside "Not your invoice" also carrying a 403,
      // means the MESSAGE distinguishes an id that exists in the school from one
      // that does not — so making them both 403 was never going to be enough.
      // Identical status, identical text: the two cases must be indistinguishable
      // or the check is a probe.
      if (!inv) throw new NotFoundException("Invoice not found");
      if (!(await this.canSeeBill(tx, p, inv.studentId))) throw new NotFoundException("Invoice not found");
      payer = await mayStartPaymentFor(tx, p, inv.studentId);
      return inv.currency;
    });
    // Staff who may see the bill but not pay it: say so BEFORE a button is drawn.
    if (!payer) return { available: false, reason: STAFF_CANNOT_START_PAYMENT, payer };
    // No switchboard wired (unit wirings): fail OPEN, exactly as the gate does.
    if (!this.channels) return { available: true, reason: null, payer };
    return { ...(await this.channels.availabilityFor(currency)), payer };
  }

  /**
   * ONE checkout across several of a pupil's bills (stage 8b). The charge is
   * named against the FIRST bill, for the bills' combined balance, and the
   * attempt records every bill it covers — settlement reads that record to
   * spread the money, whichever door the charge arrives through. Every bill must
   * be the same pupil's, issued, in one currency and owing something; one bill
   * is the ordinary checkout.
   */
  async initAcrossPayment(p: Principal, studentId: string, invoiceIds: string[], opts: { idempotencyKey?: string } = {}): Promise<InvoicePayInitDto> {
    const ids = [...new Set(invoiceIds)];
    if (ids.length !== invoiceIds.length) throw new BadRequestException("A bill is chosen twice.");
    if (ids.length < 2) throw new BadRequestException("Choose at least two bills — one bill is paid from its own page.");
    if (ids.length > MAX_BILLS_PER_CHECKOUT) throw new BadRequestException(`At most ${MAX_BILLS_PER_CHECKOUT} bills in one checkout.`);
    const first = await this.db.runAsTenantReadOnly(this.ctx(p), (tx) => tx.invoice.findFirst({ where: { id: ids[0] }, select: { studentId: true } }));
    if (!first || first.studentId !== studentId) throw new NotFoundException("Invoice not found");
    return this.initInvoicePayment(p, ids[0], { ...opts, spread: ids });
  }

  async initInvoicePayment(p: Principal, invoiceId: string, opts: { idempotencyKey?: string; spread?: string[] } = {}): Promise<InvoicePayInitDto> {
    const spread = opts.spread && opts.spread.length > 1 ? opts.spread : null;
    const { email, balance, reference, subaccount, feeBearerOverride, currency } = await this.db.runAsTenant(
      this.ctx(p),
      async (tx) => {
        const inv = await tx.invoice.findFirst({ where: { id: invoiceId } });
        // 404, not 403 — the message already said "not found" while the status
        // said otherwise, which is the one combination that confirms an invoice
        // exists to somebody who may not see it.
        if (!inv) throw new NotFoundException("Invoice not found");
        // Only the pupil or a LINKED guardian starts a payment (fees/payer.ts).
        // Staff who can SEE the bill are told why, and where money received at
        // the school goes instead — never "not found" about a bill on their screen.
        if (!(await mayStartPaymentFor(tx, p, inv.studentId))) {
          if (await this.canSeeBill(tx, p, inv.studentId)) throw new ForbiddenException(STAFF_CANNOT_START_PAYMENT);
          throw new NotFoundException("Invoice not found");
        }
        // ONLY AN ISSUED BILL CAN BE PAID.
        //
        // There was no status check at all: existence, visibility and a balance
        // above zero were the whole test. So a family could be handed a live
        // checkout page for an invoice the school had NOT issued, or had
        // explicitly VOIDED. Both proven against the running system — each
        // returned 201 with a real Paystack authorization URL:
        //
        //   DRAFT      -> https://checkout.paystack.com/ttgat8m8wc9fimv
        //   CANCELLED  -> https://checkout.paystack.com/nwagk4dqgejvcho
        //
        // A DRAFT is a bill still being written — the amount can change, lines
        // can be added, it may never be sent at all. A CANCELLED one is a bill
        // the school withdrew. Money taken against either settles through the
        // ordinary webhook onto an invoice that was never owed.
        if (inv.status !== "ISSUED" && inv.status !== "PARTIALLY_PAID") {
          throw new BadRequestException(
            inv.status === "DRAFT"
              ? "This invoice has not been issued yet"
              : inv.status === "CANCELLED"
                ? "This invoice was cancelled"
                : "This invoice is not open for payment",
          );
        }
        let balance = inv.totalMinor - (await netPaidMinor(tx, invoiceId));
        if (balance <= 0) throw new ForbiddenException(spread ? `${inv.reference} has nothing left to pay — leave it out.` : "Nothing to pay");
        if (spread) {
          // Every other bill: the SAME pupil's (so the same guardians may pay
          // it), issued, in the same currency, owing something. Refused naming
          // the bill, never silently left out — a checkout for less than the
          // payer chose would be a surprise on the card statement.
          const others = await tx.invoice.findMany({ where: { id: { in: spread.slice(1) } } });
          const byId = new Map(others.map((o) => [o.id, o]));
          for (const id of spread.slice(1)) {
            const o = byId.get(id);
            if (!o || o.studentId !== inv.studentId) throw new NotFoundException("Invoice not found");
            if (o.status !== "ISSUED" && o.status !== "PARTIALLY_PAID") throw new BadRequestException(`${o.reference} is not open for payment — leave it out.`);
            if (o.currency !== inv.currency) throw new BadRequestException(`${o.reference} is in ${o.currency}, not ${inv.currency} — one checkout is one currency.`);
            const left = o.totalMinor - (await netPaidMinor(tx, o.id));
            if (left <= 0) throw new BadRequestException(`${o.reference} has nothing left to pay — leave it out.`);
            balance += left;
          }
        }
        const user = await tx.user.findFirst({ where: { id: p.userId }, select: { email: true } });
        // The school's settlement subaccount (global registry, readable in-tenant):
        // when configured, this charge SPLITS to the school's own bank.
        const school = await tx.school.findFirst({
          where: { id: p.schoolId },
          select: { paystackSubaccountCode: true, paymentFeeBearer: true },
        });
        return {
          email: user?.email ?? "payer@school",
          balance,
          reference: `PAY-${invoiceId.slice(0, 8)}-${Date.now()}`,
          subaccount: school?.paystackSubaccountCode ?? undefined,
          feeBearerOverride: school?.paymentFeeBearer ?? null,
          currency: inv.currency,
        };
      },
    );

    // WHICH RAIL, given the currency AND what the operator has switched on.
    //
    // USD normally goes to Stripe. But PAYSTACK ALSO SETTLES USD, so while
    // Stripe is switched off, routing USD to Paystack collects money that would
    // otherwise be refused for no reason — ENTERPRISE is priced in USD, so
    // without this an ENTERPRISE school cannot pay and a USD school fee cannot
    // be paid at all. When Stripe is switched on, USD returns to it
    // automatically: the preference order lives in pickCardRail, not here.
    //
    // INITIATION only. The webhook, the verify-on-return confirm and the
    // reconciliation sweep deliberately do NOT consult the switchboard — money
    // already moved on a rail must still settle after that rail is turned off.
    const enabledChannels = (await this.channels?.enabled()) ?? [PAYMENT_CHANNELS.PAYSTACK, PAYMENT_CHANNELS.STRIPE];
    const rail = pickCardRail(currency, enabledChannels);
    if (!rail) {
      // Nothing enabled can settle this currency. Say what a payer can act on.
      throw new ServiceUnavailableException(
        `Online payment in ${currency} is not available yet. Please ask your school for another way to pay.`,
      );
    }

    // No split settlement or take-rate on the USD rail whichever gateway carries
    // it: a school's Paystack subaccount is registered for its OWN currency, so
    // splitting a USD charge into it would settle the wrong money. The charge
    // lands on the platform account and settlement to the school stays an
    // operator process — the same posture the Stripe path always had.
    const usdRail = currency === "USD";

    if (rail === PAYMENT_CHANNELS.STRIPE) {
      if (!this.stripe.isConfigured()) {
        throw new ServiceUnavailableException("USD payments are not configured");
      }
      const base = publicWebUrl();
      // The USD rail has no split: a Stripe charge settles to the PLATFORM's account.
      return this.withAttempt(p, { invoiceId, spread, provider: "STRIPE", currency, balance, chargedMinor: balance, feeMinor: 0, reference, idempotencyKey: opts.idempotencyKey, splitTo: "PLATFORM" }, () => this.stripe.createCheckoutSession({
        email,
        amountMinor: balance,
        reference,
        description: `School fees invoice`,
        metadata: {
          kind: "invoice",
          invoiceId,
          schoolId: p.schoolId,
          payerId: p.userId,
          invoiceAmountMinor: String(balance),
        },
        // {CHECKOUT_SESSION_ID} is substituted by Stripe — the return page
        // confirms the session directly (USD verify-on-return, layer 1).
        successUrl: `${base}/fees/${invoiceId}?stripe=1${spread ? `&across=${spread.length}` : ""}&session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${base}/fees/${invoiceId}?canceled=1`,
      }));
    }

    if (!this.paystack.isConfigured()) {
      throw new ServiceUnavailableException("Online payments are not configured");
    }

    // Platform take-rate: applies ONLY on split settlements (with no subaccount
    // the whole charge already lands platform-side, so a fee is meaningless).
    // PARENT bearer: the card is charged invoice + fee and the school still nets
    // the invoice; SCHOOL bearer: the card is charged the invoice and the fee
    // comes out of the school's settlement. Either way the platform's cut is the
    // gateway split's transaction_charge — it never transits the school's bank.
    // The INVOICE's currency, not the platform's. `flatMinor`/`capMinor` are
    // minor units of whatever currency the config was set in, so asking for the
    // wrong one applied a naira cap to a cedi payment — see PlatformFeeService.
    const cfg = await this.platformFees.effective(currency);
    // Whose fees and what for, shown to the school on the gateway's own record
    // of the charge (fees/bill-facts.ts gatewayFields). Best effort: a lookup
    // that fails costs the label, never the payment.
    const shown = await this.db
      .runAsTenantReadOnly(this.ctx(p), async (tx) => gatewayFields([...(await billFacts(tx, spread ?? [invoiceId])).values()]))
      .catch(() => []);
    const splitTo = usdRail ? undefined : subaccount;
    const feeMinor = splitTo ? computePlatformFeeMinor(balance, cfg) : 0;
    const bearer: PlatformFeeBearer =
      feeBearerOverride && isPlatformFeeBearer(feeBearerOverride) ? feeBearerOverride : cfg.bearer;
    const chargedMinor = bearer === PLATFORM_FEE_BEARERS.PARENT ? balance + feeMinor : balance;

    // Where this charge's money goes, recorded with it: the school's subaccount
    // as it is NOW, or the platform's account when the school has none.
    return this.withAttempt(p, { invoiceId, spread, provider: "PAYSTACK", currency, balance, chargedMinor, feeMinor, reference, idempotencyKey: opts.idempotencyKey, splitTo: splitTo ?? "PLATFORM" }, () => this.paystack.initialize({
      email,
      amountMinor: chargedMinor,
      // The INVOICE's currency. Anything Paystack cannot settle is refused by the
      // service rather than silently charged in the account's own currency.
      currency,
      reference,
      // Verify-on-return: Paystack sends the payer back here with ?reference=…
      // and the invoice page confirms the charge against the gateway directly —
      // the payment posts even if the webhook never arrives (lost-webhook
      // recovery, layer 1; the reconciliation sweep is layer 2).
      // A checkout across several bills (8b) returns to the FIRST one, saying how
      // many it paid — or the family reads one bill paid and wonders about the rest.
      callbackUrl: `${publicWebUrl()}/fees/${invoiceId}?verify=1${spread ? `&across=${spread.length}` : ""}`,
      // payerId: the signed-in user who clicked pay — the receipt goes to them
      // (plus the guardians and the student) when the webhook confirms.
      // invoiceAmountMinor/platformFeeMinor: the webhook credits the LEDGER with
      // the invoice amount only — the fee must never inflate the invoice credit.
      // seal: OUR signature over these facts — see payments/checkout-seal.ts.
      // The public key lets anybody open a checkout with any metadata; only a
      // charge carrying a seal that verifies against the gateway's own
      // reference, amount and currency is settled.
      metadata: {
        kind: "invoice",
        invoiceId,
        schoolId: p.schoolId,
        payerId: p.userId,
        invoiceAmountMinor: balance,
        platformFeeMinor: feeMinor,
        ...(shown.length ? { custom_fields: shown } : {}),
        feeBearer: bearer,
        seal: sealCheckout(
          invoiceSealFields({
            reference,
            invoiceId,
            schoolId: p.schoolId,
            payerId: p.userId,
            invoiceAmountMinor: balance,
            platformFeeMinor: feeMinor,
            chargedMinor,
            currency,
          }),
        ),
      },
      // Split settlement: money lands in the SCHOOL's bank; the school bears the
      // gateway fee on its own collections. Unset → legacy platform settlement,
      // which is also what a USD charge uses (see splitTo above).
      subaccount: splitTo,
      bearer: "subaccount",
      transactionChargeMinor: feeMinor,
    }));
  }

  /**
   * RECORD THE ATTEMPT BEFORE ASKING THE PROVIDER (stage 4), and never open a
   * second live checkout for the same payment.
   *
   * There was no record of a checkout until money arrived: a reference minted
   * on the fly went to the gateway and nowhere else. A double click, a second
   * tab or a retry after a slow page opened ANOTHER live checkout — two ways
   * for one family to pay one bill twice — and a provider that timed out left
   * no trace at all. Now, under a lock per (invoice, payer):
   *   1. the same Idempotency-Key returns the same attempt, never a second;
   *   2. a still-open checkout for the same amount is HANDED BACK;
   *   3. one still being opened (a concurrent click) is refused with 409;
   *   4. otherwise an attempt is written CREATED, the provider is asked, and
   *      the attempt becomes PENDING with its URL — or FAILED with the reason.
   * It settles to SUCCEEDED in the settlement transaction, by reference.
   */
  private async withAttempt(
    p: Principal,
    a: {
      invoiceId: string;
      /** Every bill this checkout covers, first = `invoiceId` (stage 8b); null = that one. */
      spread: string[] | null;
      provider: "PAYSTACK" | "STRIPE";
      currency: string;
      balance: number;
      chargedMinor: number;
      feeMinor: number;
      reference: string;
      idempotencyKey?: string;
      /** Where the money goes: the subaccount code, or "PLATFORM". */
      splitTo: string;
    },
    open: () => Promise<{ authorizationUrl: string }>,
  ): Promise<InvoicePayInitDto> {
    const dto = (x: { id: string; reference: string; authorizationUrl: string; invoiceAmountMinor: number; platformFeeMinor: number; chargedMinor: number }, reused: boolean): InvoicePayInitDto => ({
      authorizationUrl: x.authorizationUrl,
      reference: x.reference,
      invoiceAmountMinor: x.invoiceAmountMinor,
      feeMinor: x.platformFeeMinor,
      chargedMinor: x.chargedMinor,
      attemptId: x.id,
      reused,
    });
    const decided = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      // One opener at a time per (bill, payer): two clicks queue here, and the
      // second finds the first's attempt instead of racing it. EVERY bill the
      // checkout covers is locked, in a fixed order — locking the first alone
      // let a checkout over [A, B] and one over [B] open side by side.
      const bills = [...new Set([a.invoiceId, ...(a.spread ?? [])])].sort();
      for (const bill of bills) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"pay-attempt:" + bill + ":" + p.userId}))`;
      }
      const now = new Date();
      if (a.idempotencyKey) {
        const same = await tx.paymentAttempt.findFirst({ where: { idempotencyKey: a.idempotencyKey } });
        if (same) {
          if (same.invoiceId !== a.invoiceId || same.payerId !== p.userId || !sameBills(same.spreadInvoiceIds, a.spread)) {
            throw new ConflictException("This request key was already used for a different payment");
          }
          if (same.status === "PENDING" && same.authorizationUrl) return { kind: "reuse" as const, dto: dto({ ...same, authorizationUrl: same.authorizationUrl }, true) };
          if (same.status === "SUCCEEDED") throw new ConflictException("This payment has already been completed");
          if (same.status === "CREATED") throw new ConflictException("This payment is still being started — wait a moment, then try again");
          throw new ServiceUnavailableException(same.failureReason ?? "This payment could not be started — try again");
        }
      }
      // THE EARLIER STATE FIRST. An attempt only moves forward (CREATED ->
      // PENDING), and each statement here reads its own snapshot. Asking "is
      // one live?" before "is one being opened?" let the first click move from
      // CREATED to PENDING BETWEEN the two reads and be seen by neither — and a
      // second checkout was opened for the same bill. Asked this way round, a
      // CREATED row seen here is refused, and one that has just become PENDING
      // is found by the next read and handed back.
      const starting = await tx.paymentAttempt.findFirst({
        where: { invoiceId: a.invoiceId, payerId: p.userId, status: "CREATED" },
        select: { id: true, createdAt: true },
      });
      if (starting && starting.createdAt.getTime() > now.getTime() - STALE_OPENING_MS) throw new ConflictException(OPENING_NOW);
      // One left by a process that died between asking the provider and
      // recording the answer: nobody got a link from it, so it is closed and
      // a new one opened. (It still settles if money somehow arrives — see
      // the settlement's attempt update.)
      if (starting) {
        await tx.paymentAttempt.updateMany({
          where: { id: starting.id, status: "CREATED" },
          data: { status: "FAILED", failureReason: "Never completed — the server stopped while opening the checkout" },
        });
      }
      const open = await tx.paymentAttempt.findFirst({
        where: {
          invoiceId: a.invoiceId,
          payerId: p.userId,
          provider: a.provider,
          currency: a.currency,
          invoiceAmountMinor: a.balance,
          chargedMinor: a.chargedMinor,
          // The SAME bills — a live checkout for one bill is not a checkout for three.
          spreadInvoiceIds: { equals: a.spread ?? [] },
          // And the SAME destination: a checkout opened before the school changed
          // its settlement account pays the OLD one, and is not handed back after.
          splitTo: a.splitTo,
          status: "PENDING",
          expiresAt: { gt: now },
          authorizationUrl: { not: null },
        },
        orderBy: { createdAt: "desc" },
      });
      if (open) return { kind: "reuse" as const, dto: dto({ ...open, authorizationUrl: open.authorizationUrl! }, true) };
      // A DIFFERENT live checkout of this payer's that covers any of these bills
      // — the same bill for another amount, or another set that includes it. A
      // provider's link cannot be withdrawn once issued, so opening this one as
      // well is two live ways to pay one bill; refused until the other expires.
      const overlapping = await tx.paymentAttempt.findFirst({
        where: {
          payerId: p.userId,
          status: "PENDING",
          expiresAt: { gt: now },
          authorizationUrl: { not: null },
          OR: [{ invoiceId: { in: bills } }, { spreadInvoiceIds: { hasSome: bills } }],
        },
        orderBy: { expiresAt: "desc" },
        select: { expiresAt: true },
      });
      if (overlapping?.expiresAt) {
        const minutes = Math.max(1, Math.ceil((overlapping.expiresAt.getTime() - now.getTime()) / 60_000));
        throw new ConflictException(
          `You already have a card payment open that covers ${bills.length > 1 ? "one of these bills" : "this bill"}. Finish it in the tab where it opened, or start this one in ${minutes} minute${minutes === 1 ? "" : "s"}, when that one expires — paying both would charge you twice.`,
        );
      }
      const created = await tx.paymentAttempt
        .create({
        data: {
          schoolId: p.schoolId,
          reference: a.reference,
          idempotencyKey: a.idempotencyKey ?? null,
          invoiceId: a.invoiceId,
          payerId: p.userId,
          provider: a.provider,
          currency: a.currency,
          invoiceAmountMinor: a.balance,
          chargedMinor: a.chargedMinor,
          platformFeeMinor: a.feeMinor,
          spreadInvoiceIds: a.spread ?? [],
          splitTo: a.splitTo,
        },
        select: { id: true },
      })
        .catch((e: unknown) => {
          // The one-opening index (or the idempotency key) caught a racing
          // click — the SAME answer the read above gives, never a 500.
          if ((e as { code?: string }).code === "P2002") throw new ConflictException(OPENING_NOW);
          throw e;
        });
      await this.audit.record(
        {
          actorId: p.userId,
          action: "fee.payment.attempt",
          entity: "payment_attempt",
          entityId: created.id,
          schoolId: p.schoolId,
          metadata: { invoiceId: a.invoiceId, ...(a.spread ? { spreadInvoiceIds: a.spread } : {}), reference: a.reference, provider: a.provider, chargedMinor: a.chargedMinor, currency: a.currency },
        },
        tx,
      );
      return { kind: "new" as const, attemptId: created.id };
    });
    if (decided.kind === "reuse") return decided.dto;

    let authorizationUrl: string;
    try {
      ({ authorizationUrl } = await open());
    } catch (err) {
      await this.db.runAsTenant(this.ctx(p), (tx) =>
        tx.paymentAttempt.updateMany({
          where: { id: decided.attemptId, status: "CREATED" },
          data: { status: "FAILED", failureReason: String((err as Error)?.message ?? err).slice(0, 500) },
        }),
      );
      throw err;
    }
    await this.db.runAsTenant(this.ctx(p), (tx) =>
      tx.paymentAttempt.updateMany({
        where: { id: decided.attemptId, status: "CREATED" },
        // How long we hand this checkout back instead of opening another, and
        // after which the screen calls it abandoned. Shorter than either
        // provider's own window, so a handed-back link is never a dead one.
        data: { status: "PENDING", authorizationUrl, expiresAt: new Date(Date.now() + ATTEMPT_REUSE_MS) },
      }),
    );
    return {
      authorizationUrl,
      reference: a.reference,
      invoiceAmountMinor: a.balance,
      feeMinor: a.feeMinor,
      chargedMinor: a.chargedMinor,
      attemptId: decided.attemptId,
      reused: false,
    };
  }

  /** The school's fee-settlement posture (never the full account number). */
  async getSettlement(p: Principal): Promise<SettlementAccountDto> {
    // What this school can actually do, worked out BEFORE the form is drawn.
    const region = await this.region.forSchool(p.schoolId);
    // The fee this school's payers would actually be charged, in the school's
    // own currency — a naira config says nothing about a cedi school.
    const cfg = await this.platformFees.effective(region.currency);
    const country = paystackCountry(region.country);
    const blockedReason = paystackSettlementBlocker(region.country);
    // Ask the account what it can charge rather than trusting the static list.
    // Null (unknown) is reported as such and never as "no": an unreachable
    // /balance must not tell a working school its currency is unsupported.
    const merchantCurrencies = await this.paystack.merchantCurrencies();
    const feeCurrency = region.currency ?? null;
    const merchantCanChargeCurrency =
      merchantCurrencies === null || !feeCurrency
        ? null
        : merchantCurrencies.includes(feeCurrency.toUpperCase());
    // A requested change of account, awaiting a second fee approver (F21).
    const pendingChange = (await this.moneyControl?.pending(p, "SETTLEMENT")) ?? null;
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const school = await tx.school.findFirst({
        where: { id: p.schoolId },
        select: {
          paystackSubaccountCode: true,
          settlementBankCode: true,
          settlementBankName: true,
          settlementAccountLast4: true,
          paymentFeeBearer: true,
        },
      });
      // What the platform is holding for this school, PER CURRENCY — the same
      // read the operator's holding view and the release use (one predicate,
      // `fees/held-settlement.ts`). UNRELEASED only: a balance that still
      // counted discharged payments would tell a school it was owed money it
      // had already received.
      const held = await heldByCurrencyInTx(tx, p.schoolId);
      // The latest approved change still in flight — or the latest refusal, so a
      // school is told its approved account did NOT go through (until a newer
      // change replaces it).
      const latest = await tx.schoolSettlementAccount.findFirst({
        where: { workflowRequestId: { not: null } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { status: true, accountLast4: true, lastError: true, applyAttempts: true, createdAt: true },
      });
      const applyingChange =
        latest && (latest.status === "PENDING" || latest.status === "FAILED" || latest.status === "REJECTED")
          ? { status: latest.status as "PENDING" | "FAILED" | "REJECTED", accountLast4: latest.accountLast4, lastError: latest.lastError, attempts: latest.applyAttempts, approvedAt: latest.createdAt }
          : null;
      return {
        held,
        pendingChange,
        applyingChange,
        configured: !!school?.paystackSubaccountCode,
        countryName: country ? region.country : null,
        accountLabel: country?.accountLabel ?? null,
        blockedReason,
        feeCurrency,
        merchantCanChargeCurrency,
        bankCode: school?.settlementBankCode ?? null,
        bankName: school?.settlementBankName ?? null,
        accountLast4: school?.settlementAccountLast4 ?? null,
        subaccountCode: school?.paystackSubaccountCode ?? null,
        feeBearer:
          school?.paymentFeeBearer && isPlatformFeeBearer(school.paymentFeeBearer) ? school.paymentFeeBearer : null,
        // A worked example (fee on ₦10,000) so the bearer choice is informed.
        sampleFeeMinor: computePlatformFeeMinor(1_000_000, cfg),
      };
    });
  }

  /**
   * The banks THIS SCHOOL can settle to.
   *
   * `listBanks` has always taken a country and defaulted to Nigeria, and this —
   * the only caller that matters — passed nothing. Verified live: a school set
   * to Ghana was offered 279 Nigerian banks, "9jaPay Microfinance Bank" among
   * them, and not one Ghanaian bank. Paystack serves the right list per country
   * and was simply never asked (ghana 57, kenya 99, south africa 33).
   */
  async listSettlementBanks(p: Principal): Promise<Array<{ code: string; name: string }>> {
    if (!this.paystack.isConfigured()) {
      throw new ServiceUnavailableException("Online payments are not configured");
    }
    const country = await this.settlementCountry(p);
    const blocked = paystackSettlementBlocker(country?.code ?? null);
    if (blocked) throw new BadRequestException(blocked);
    return this.paystack.listBanks(country!.slug);
  }

  /** The school's own country, as the settlement rules understand it. */
  private async settlementCountry(p: Principal) {
    const region = await this.region.forSchool(p.schoolId);
    return paystackCountry(region.country);
  }

  /**
   * The account number's shape is the COUNTRY's, not Nigeria's.
   *
   * This was `/^\d{10}$/` — a NUBAN — in both places that take an account
   * number, so a Ghanaian or Kenyan school could not save an account even once
   * it had found its bank. The bounds are deliberately permissive: what actually
   * protects the money is resolving the account to a name the school reads back,
   * and a length rule invented here would only refuse valid accounts.
   */
  private async assertAccountNumberShape(p: Principal, accountNumber: string) {
    const country = await this.settlementCountry(p);
    const blocked = paystackSettlementBlocker(country?.code ?? null);
    if (blocked) throw new BadRequestException(blocked);
    const digits = accountNumber.trim();
    if (!/^\d+$/.test(digits) || digits.length < country!.minDigits || digits.length > country!.maxDigits) {
      throw new BadRequestException(
        `Enter the school's ${country!.accountLabel} — digits only` +
          (country!.minDigits === country!.maxDigits ? `, ${country!.minDigits} of them.` : "."),
      );
    }
    return country!;
  }

  /**
   * Read back the NAME an account is held in, before anything is saved.
   *
   * A lookup, not a mutation: it writes nothing and commits the school to
   * nothing. It exists so the school sees whose account it is about to send
   * every parent's fees to, while there is still time to notice it is not
   * theirs. Refused for an unresolvable account rather than guessed at.
   */
  async resolveSettlementAccount(
    p: Principal,
    input: { bankCode: string; accountNumber: string },
  ): Promise<{ accountName: string }> {
    if (!this.paystack.isConfigured()) {
      throw new ServiceUnavailableException("Online payments are not configured");
    }
    await this.assertAccountNumberShape(p, input.accountNumber);
    const resolved = await this.paystack.resolveAccount(input.bankCode, input.accountNumber);
    if (!resolved) {
      throw new BadRequestException(
        "That account number could not be verified with the bank. Check the number and the bank, then try again.",
      );
    }
    return resolved;
  }

  /**
   * The school chooses who bears the platform's convenience fee on ITS online
   * collections: PARENT (payer pays invoice + fee) or SCHOOL (fee comes out of
   * settlement). The school registry is global (app role SELECT-only), so the
   * write uses the PRIVILEGED client — same posture as setSettlement. Audited.
   */
  @RunsPrivileged()
  async setFeeBearer(p: Principal, bearer: string): Promise<SettlementAccountDto> {
    if (!isPlatformFeeBearer(bearer)) throw new BadRequestException("bearer must be PARENT or SCHOOL");
    const client = this.privileged.client;
    if (!client) {
      throw new ServiceUnavailableException("Settlement management requires the privileged database configuration");
    }
    await client.school.update({ where: { id: p.schoolId }, data: { paymentFeeBearer: bearer } });
    await this.db.runAsTenant(this.ctx(p), (tx) =>
      this.audit.record(
        {
          actorId: p.userId,
          action: "fee.settlement.fee_bearer",
          entity: "school",
          entityId: p.schoolId,
          schoolId: p.schoolId,
          metadata: { bearer },
        },
        tx,
      ),
    );
    return this.getSettlement(p);
  }

  /**
   * Set the school's SETTLEMENT bank: creates a Paystack subaccount and stamps
   * its code on the school. From then on, every parent fee charge splits to the
   * school's own bank (the platform keeps only the per-charge take-rate).
   * Money-critical: fee.manage + step-up at the controller; audited. The school
   * registry is global (app role SELECT-only), so the write uses the PRIVILEGED
   * client. Full account numbers are NEVER stored — only the last 4 digits.
   */
  @RunsPrivileged()
  async setSettlement(
    p: Principal,
    input: { bankCode: string; accountNumber: string; confirmedAccountName: string },
  ): Promise<SettlementAccountDto> {
    if (!this.paystack.isConfigured()) {
      throw new ServiceUnavailableException("Online payments are not configured");
    }
    const client = this.privileged.client;
    if (!client) {
      throw new ServiceUnavailableException("Settlement management requires the privileged database configuration");
    }
    await this.assertAccountNumberShape(p, input.accountNumber);
    const school = await client.school.findFirst({ where: { id: p.schoolId }, select: { name: true } });
    if (!school) throw new ServiceUnavailableException("School not found");

    // VERIFY THE ACCOUNT BELONGS TO SOMEONE THE SCHOOL RECOGNISES.
    //
    // Creating a subaccount proves the account exists; it says nothing about
    // whose it is. A transposed digit landing on another valid account at the
    // same bank is accepted silently, and every parent fee then settles to a
    // stranger — with the invoice marked PAID at both ends, so nothing here
    // ever notices. The card resolves the name and sends it back with the
    // save; requiring it to match means the school has actually read it.
    const resolved = await this.paystack.resolveAccount(input.bankCode, input.accountNumber);
    if (!resolved) {
      throw new BadRequestException(
        "That account number could not be verified with the bank. Check the number and the bank, then try again.",
      );
    }
    // The confirmation is what makes this a human check rather than a round
    // trip we make on the school's behalf and ignore.
    if (normaliseAccountName(input.confirmedAccountName) !== normaliseAccountName(resolved.accountName)) {
      throw new BadRequestException(
        `This account is in the name "${resolved.accountName}". Confirm that name to continue.`,
      );
    }

    // SECURITY (finding F21): NOT applied here. Pointing every parent card
    // charge at a new account is a money control, and one fee.manage holder
    // could do it alone, telling nobody. It becomes a MONEY_CONTROL_CHANGE
    // request a DIFFERENT fee approver must approve; the subaccount is created
    // by the approval itself (MoneyControlService), and every fee approver is
    // told about the request now.
    if (!this.moneyControl) throw new ServiceUnavailableException("Settlement changes are not available");
    await this.moneyControl.requestSettlement(p, {
      bankCode: input.bankCode,
      accountNumber: input.accountNumber,
      accountName: resolved.accountName,
      bankLabel: null,
    });
    return this.getSettlement(p);
  }

  /** The school's Retry now: its approved settlement change, applied at once. */
  async retrySettlementChange(p: Principal): Promise<SettlementAccountDto> {
    if (!this.moneyControl) throw new ServiceUnavailableException("Settlement changes are not available");
    await this.moneyControl.retrySettlementChange(p);
    return this.getSettlement(p);
  }

  /** The fleet retry sweep (operator, and the scheduled job). */
  recoverSettlementChanges(trigger: "SCHEDULED" | "MANUAL") {
    if (!this.moneyControl) throw new ServiceUnavailableException("Settlement changes are not available");
    return this.moneyControl.recoverSettlementChanges(trigger);
  }

  /**
   * Account-wide Paystack webhook. Verify once, then dispatch by metadata.kind:
   * "subscription" -> platform billing; otherwise an invoice charge.
   */
  async handleWebhook(rawBody: Buffer | undefined, signature: string | undefined): Promise<{ ok: boolean }> {
    const event = this.paystack.verify(rawBody, signature);
    if (!event) return { ok: true }; // disabled / nothing to do
    // THE INBOX (stage 4): every verified event is recorded BEFORE dispatch
    // (append-only evidence — even events downstream drops), CLAIMED so a
    // redelivery of one already processed is not run again, and its outcome is
    // recorded, so a dispatch that throws is a FAILED event an operator can see
    // and replay rather than a line in a log.
    const evtMeta = (event.data.metadata ?? event.data.transaction?.metadata ?? {}) as { schoolId?: string };
    return this.gatewayEvents.process(
      {
        gateway: "PAYSTACK",
        eventType: event.event,
        reference: event.data.reference ?? event.data.transaction?.reference ?? null,
        schoolId: evtMeta.schoolId ?? null,
        payload: event,
        providerEventId: paystackEventId(event, payloadHash(event)),
      },
      () => this.dispatchPaystack(event),
    );
  }

  /**
   * Route ONE verified Paystack event to whatever it concerns. Called by the
   * webhook above and by an operator's REPLAY of a stored event (which was
   * verified when it arrived) — one dispatcher, so a replay cannot take a path
   * the original delivery would not have.
   */
  async dispatchPaystack(event: PaystackEvent): Promise<{ ok: boolean }> {
    // Dispute events first: their `data` is a DISPUTE (no metadata.kind) — the
    // tenant is resolved from the disputed transaction inside DisputesService.
    if (event.event.startsWith("charge.dispute.")) return this.disputes.applyDisputeEvent(event);
    const kind = (event.data.metadata as { kind?: string } | undefined)?.kind;
    if (kind === "subscription") return this.billing.applySubscriptionPayment(event);
    if (kind === "admission_form") return this.admissions.applyFormFeePayment(event);
    if (kind === "credits") return this.messageCredits.applyPurchase(event);
    if (kind === "prepay") return this.paymentPlans.applyPrepayment(event);
    if (event.event !== "charge.success") return { ok: true };
    // Dedicated-account (virtual NUBAN) transfers carry NO metadata — the
    // customer code maps back to the student inside VirtualAccountsService.
    if (isDedicatedAccountCredit(event)) return this.virtualAccounts.applyDedicatedCredit(event);
    return this.handleInvoiceCharge(event);
  }

  /** On charge.success for an invoice: verify the charge is one WE opened
   *  (its seal), then delegate to the shared, idempotent settlement path. */
  private async handleInvoiceCharge(event: PaystackEvent): Promise<{ ok: boolean }> {
    const meta = (event.data.metadata ?? {}) as Record<string, unknown>;
    if (meta.kind !== undefined && meta.kind !== "invoice") return { ok: true };
    if (!meta.invoiceId || !meta.schoolId) return { ok: true };
    // SECURITY (finding F3): the webhook signature proves PAYSTACK sent this,
    // not that WE wrote the metadata — anybody holding the public key can open
    // a checkout declaring any invoice, school and credit. Only a seal that
    // verifies against the event's own reference, amount and currency is
    // ours. Anything else posts NOTHING. Still a 2xx: a non-2xx makes the
    // gateway retry, and retrying will not make the charge genuine. The event
    // is already in gateway_event, so the evidence is kept.
    const charge = verifiedInvoiceCharge(meta, {
      reference: event.data.reference,
      amountMinor: event.data.amount,
      currency: event.data.currency,
    });
    if (!charge) {
      this.logger.error(
        `paystack invoice charge ${event.data.reference ?? "?"} has NO VALID SEAL — not posted. Either it was ` +
          `opened outside this platform with forged metadata, or it predates sealing; if the latter is genuine, ` +
          `record it by hand from the invoice page after checking the gateway.`,
      );
      return { ok: true };
    }
    const feeBearer = meta.feeBearer;
    // The LEDGER credit is the invoice amount, never the charged total: with a
    // parent-borne convenience fee the charge exceeds the invoice by the fee,
    // and crediting the full charge would silently overpay every invoice.
    await this.settlement.applyOnlinePayment({
      schoolId: charge.schoolId,
      invoiceId: charge.invoiceId,
      creditMinor: charge.invoiceAmountMinor,
      chargedMinor: event.data.amount,
      // From the SIGNED event — what Paystack says it charged, not what we hoped.
      currency: (event.data.currency ?? "").toUpperCase(),
      reference: event.data.reference,
      payerId: charge.payerId,
      platformFeeMinor: charge.platformFeeMinor,
      note:
        charge.platformFeeMinor > 0
          ? `Online (Paystack) · platform fee ${feeBearer === "SCHOOL" ? "school-borne" : "payer-borne"}`
          : "Online (Paystack)",
    });
    return { ok: true };
  }

  /**
   * Verify-on-return (lost-webhook recovery, layer 1): the payer lands back on
   * the invoice page with ?reference=…, and we confirm the charge DIRECTLY
   * against the gateway — if it settled and the webhook never arrived, the
   * payment posts here, idempotently. The metadata must match the invoice the
   * caller is looking at AND the caller's own school (the reference is
   * payer-visible in the redirect URL; nothing here trusts it beyond using it
   * as a lookup key at the gateway).
   */
  async confirmInvoicePayment(
    p: Principal,
    invoiceId: string,
    reference: string,
  ): Promise<{ status: "posted" | "already_recorded" | "not_settled" }> {
    // The caller must be able to see this invoice (payer/guardian/staff); we also
    // read its currency to pick the gateway to verify against.
    const currency = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const inv = await tx.invoice.findFirst({ where: { id: invoiceId }, select: { studentId: true, currency: true } });
      // Same rule as every other invoice read here: 404, same message both ways.
      if (!inv) throw new NotFoundException("Invoice not found");
      if (!(await this.canSeeBill(tx, p, inv.studentId))) throw new NotFoundException("Invoice not found");
      return inv.currency;
    });

    // USD → verify the Stripe Checkout session (the `reference` here is the
    // session id from ?session_id=…). We settle on the session's
    // client_reference_id — the SAME key the webhook uses — so confirm and
    // webhook can never double-post (settlement is idempotent on it).
    if (currency === "USD") {
      if (!this.stripe.isConfigured()) throw new ServiceUnavailableException("USD payments are not configured");
      const session = await this.stripe.retrieveCheckoutSession(reference);
      if (!session || session.paymentStatus !== "paid" || !session.clientReferenceId) return { status: "not_settled" };
      const meta = session.metadata as { kind?: string; invoiceId?: string; schoolId?: string; payerId?: string; invoiceAmountMinor?: string };
      if (meta.kind !== "invoice" || meta.invoiceId !== invoiceId || meta.schoolId !== p.schoolId) return { status: "not_settled" };
      const credit = Number(meta.invoiceAmountMinor ?? 0) > 0 ? Number(meta.invoiceAmountMinor) : session.amountTotal;
      const outcome = await this.settlement.applyOnlinePayment({
        schoolId: p.schoolId,
        invoiceId,
        creditMinor: credit,
        chargedMinor: session.amountTotal,
        currency: session.currency,
        reference: session.clientReferenceId,
        payerId: meta.payerId ?? p.userId,
        note: "Online (Stripe, USD) · confirmed on return",
      });
      // A REFUSAL is not "already recorded" — that told a payer their money was
      // on the ledger when settlement had declined it.
      return { status: outcome === "posted" ? "posted" : outcome === "duplicate" ? "already_recorded" : "not_settled" };
    }

    if (!this.paystack.isConfigured()) {
      throw new ServiceUnavailableException("Online payments are not configured");
    }
    const verified = await this.paystack.verifyTransaction(reference);
    if (!verified || verified.status !== "success") return { status: "not_settled" };
    // A charge WE opened (its seal verifies against the gateway's own figures —
    // see handleInvoiceCharge), for THIS invoice in THIS school.
    const charge = verifiedInvoiceCharge(verified.metadata, {
      reference,
      amountMinor: verified.amountMinor,
      currency: verified.currency,
    });
    if (!charge || charge.invoiceId !== invoiceId || charge.schoolId !== p.schoolId) {
      if (!charge) this.logger.error(`paystack confirm ${reference}: NO VALID SEAL — not posted`);
      return { status: "not_settled" };
    }
    const outcome = await this.settlement.applyOnlinePayment({
      schoolId: p.schoolId,
      invoiceId,
      creditMinor: charge.invoiceAmountMinor,
      chargedMinor: verified.amountMinor,
      currency: verified.currency,
      reference,
      payerId: charge.payerId ?? p.userId,
      platformFeeMinor: charge.platformFeeMinor,
      note: "Online (Paystack) · confirmed on return",
    });
    return { status: outcome === "posted" ? "posted" : outcome === "duplicate" ? "already_recorded" : "not_settled" };
  }

  /**
   * Every online payment attempt on an invoice, newest first (stage 4) — the
   * answer to "I paid but it shows unpaid": was a checkout opened, by whom,
   * for how much, and did money arrive. Seen by whoever can see the invoice:
   * the finance read scope, or the pupil and their guardians (404 otherwise).
   * Bounded by what one invoice attracts — a handful of clicks — and capped
   * anyway, saying so.
   */
  async listAttempts(p: Principal, invoiceId: string): Promise<{ items: PaymentAttemptDto[]; total: number }> {
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const inv = await tx.invoice.findFirst({ where: { id: invoiceId }, select: { studentId: true } });
      if (!inv) throw new NotFoundException("Invoice not found");
      const family =
        p.userId === inv.studentId ||
        !!(await tx.parentChild.findFirst({ where: { parentId: p.userId, studentId: inv.studentId }, select: { id: true } }));
      if (!family && !inFinanceReadScope(p.roles)) throw new NotFoundException("Invoice not found");
      const [rows, total] = await Promise.all([
        tx.paymentAttempt.findMany({ where: { invoiceId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 50 }),
        tx.paymentAttempt.count({ where: { invoiceId } }),
      ]);
      const payers = rows.length
        ? await tx.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.payerId).filter((x): x is string => x !== null))] } }, select: { id: true, name: true } })
        : [];
      const name = new Map(payers.map((u) => [u.id, u.name]));
      const now = Date.now();
      return {
        total,
        items: rows.map((r) => ({
          id: r.id,
          reference: r.reference,
          provider: r.provider,
          currency: r.currency,
          invoiceAmountMinor: r.invoiceAmountMinor,
          chargedMinor: r.chargedMinor,
          status: r.status as PaymentAttemptDto["status"],
          abandoned: r.status === "PENDING" && !!r.expiresAt && r.expiresAt.getTime() < now,
          failureReason: r.failureReason,
          payerName: r.payerId ? (name.get(r.payerId) ?? null) : null,
          paymentId: r.paymentId,
          createdAt: r.createdAt,
          settledAt: r.settledAt,
        })),
      };
    });
  }

  private async canSeeBill(tx: import("../integrity/integrity.foundation").TenantTx, p: Principal, studentId: string): Promise<boolean> {
    if (p.userId === studentId) return true;
    const link = await tx.parentChild.findFirst({ where: { parentId: p.userId, studentId }, select: { id: true } });
    if (link) return true;
    // The finance office may SEE a bill's payment state and CONFIRM a charge the
    // family already made (verify-on-return moves no money); it may NOT start
    // one — that is `mayStartPaymentFor` (fees/payer.ts). No super_admin scope.
    return inFinanceOffice(p.roles);
  }
}
