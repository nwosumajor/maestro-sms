// Fees / Billing response DTOs (wire form: dates are ISO strings).

/** A page of invoices plus the cursor for the next one (null = end of list). */
export interface InvoicePageDto {
  items: InvoiceListItemDto[];
  nextCursor: string | null;
}

/**
 * The headline figures on the fees page. Money in integer minor units.
 *
 * `currency` is the SCHOOL's own and `outstandingMinor`/`collectedMinor` are
 * denominated in it. It used to be the literal `"NGN"` with a comment saying
 * "the ledger is single-currency per school in practice" — wrong twice over: a
 * Ghanaian school's total was labelled in naira, and a school that also bills
 * USD had cents added to its kobo. `byCurrency` carries every currency the
 * ledger holds, the school's own first and always present.
 */
export interface InvoiceSummaryDto {
  outstandingMinor: number;
  collectedMinor: number;
  /** Billable invoices past their due date with a balance still owing. */
  overdueCount: number;
  currency: string;
  byCurrency: Array<{ currency: string; outstandingMinor: number; collectedMinor: number; overdueCount: number }>;
}

export interface InvoiceListItemDto {
  id: string;
  reference: string;
  status: string;
  currency: string;
  totalMinor: number;
  dueDate: Date;
  /** WHOSE bill and what it is for — so a list of bills can be read without
   *  opening each one. */
  studentId: string;
  studentName: string | null;
  /** The school's own number for the pupil, when it has one. */
  admissionNumber: string | null;
  /** The pupil's current class (the first by name if in several), or null. */
  className: string | null;
  /** What it is for: the fee schedule that raised it, or its lines. */
  purpose: string;
  /** Net paid (its allocations) and what is left on it now. */
  paidMinor: number;
  balanceMinor: number;
}

export interface InvoiceLineItemDto {
  id: string;
  description: string;
  amountMinor: number;
  quantity: number;
}

export interface InvoicePaymentDto {
  id: string;
  amountMinor: number;
  method: string;
  /** POSTED | PENDING_APPROVAL | REJECTED — receipts exist only for POSTED. */
  status: string;
  /** PAYMENT | REFUND | SCHOLARSHIP | CREDIT. */
  kind: string;
  paidAt: Date;
  reference: string | null;
  /** The ISSUED receipt's stored number (stage 6a) — money received only. */
  receiptNumber: string | null;
  /** This row reverses a LOST chargeback (stage 7b): the payer's bank took the
   *  money back. A REFUND by kind, but nobody at the school sent it — so it is
   *  labelled for what it is, and has no refund document. */
  chargeback: boolean;
}

export interface InvoiceDetailDto {
  id: string;
  /** The billed student (drives the virtual-account card on the detail page). */
  studentId: string;
  /**
   * WHOSE bill and WHAT FOR, in the same words every email, PDF and gateway
   * record about it uses (api fees/bill-facts.ts) — so a family with several
   * children, and a bursar reconciling, can tell bills apart at a glance.
   */
  pupil: { name: string; className: string | null; admissionNumber: string | null };
  purpose: string;
  reference: string;
  status: string;
  currency: string;
  totalMinor: number;
  amountPaidMinor: number;
  balanceMinor: number;
  /**
   * Money on this invoice awaiting a second signature.
   *
   * The service has returned it since maker-checker was built; this interface
   * never declared it, so the web could not read it and no screen showed it.
   * It matters more now that the overpayment guard COUNTS it: a bursar refused a
   * payment is refused because of this figure, and it was the one number not on
   * the page.
   */
  pendingApprovalMinor: number;
  /**
   * Refunds of this bill that are DECIDED and not yet in the ledger (stage 7a):
   * approved, with the card provider, or failed and to be sent again. Shown to
   * whoever can see the invoice — a family told "approved" by notification
   * otherwise saw nothing on the bill until the money had gone. A request still
   * awaiting a decision is not shown: nothing has been promised yet.
   */
  refundsInProgress: Array<{ number: string; amountMinor: number; status: string }>;
  overdue: boolean;
  dueDate: Date;
  notes: string | null;
  /** When and why it was cancelled — null on an open invoice, and on one
   *  cancelled before the reason was recorded. */
  cancelledAt: Date | null;
  cancellationReason: string | null;
  /** The fee schedule VERSION that generated it (stage 2); null on a bill
   *  raised by hand or by a hostel/transport/library run. */
  scheduleId: string | null;
  lineItems: InvoiceLineItemDto[];
  payments: InvoicePaymentDto[];
  /**
   * Where this invoice's PAID figure comes from (stage 5): every amount applied
   * to it, signed — a refund or a reversal is negative. A payment recorded on
   * another invoice can appear here, and one recorded here can have been moved
   * elsewhere; `amountPaidMinor` is exactly the sum of these.
   */
  allocations: InvoiceAllocationDto[];
  /** A request to cancel this invoice INTO the pupil's credit, awaiting a fee
   *  approver — null when there is none. */
  pendingCancellation: PendingCancellationDto | null;
}

export interface InvoiceAllocationDto {
  id: string;
  paymentId: string;
  amountMinor: number;
  /** Set on a reversal: the allocation it cancels. */
  reversesId: string | null;
  reason: string | null;
  createdAt: Date;
  payment: { kind: string; method: string; reference: string | null; paidAt: Date; invoiceId: string };
}

export interface PendingCancellationDto {
  requestId: string;
  /** The money that will become credit — what was on the invoice when asked. */
  amountMinor: number;
  reason: string;
  requestedById: string;
  requestedByName: string | null;
  requestedAt: Date;
}

/** The outcome of POST /invoices/:id/cancel. An invoice holding nothing is
 *  cancelled at once; one holding money waits for a second fee approver. */
export type CancelInvoiceResultDto =
  | { cancelled: true; invoiceId: string }
  | { pendingApproval: true; requestId: string; creditMinor: number };

/** One open invoice the money-across-invoices form can pay. */
export interface OpenInvoiceDto {
  id: string;
  reference: string;
  status: string;
  dueDate: Date;
  createdAt: Date;
  totalMinor: number;
  paidMinor: number;
  /** Awaiting a second signature — already committed against the bill. */
  pendingMinor: number;
  /** What a new payment can still go to: total − paid − pending. */
  outstandingMinor: number;
}

/** GET /students/:id/open-invoices — what a payment recorded at the desk for
 *  this pupil can be spread over, one currency at a time. */
export interface StudentOpenInvoicesDto {
  studentId: string;
  studentName: string;
  currencies: Array<{ currency: string; invoices: OpenInvoiceDto[]; creditMinor: number }>;
}

/** POST /students/:id/payments — a payment spread over a pupil's invoices. */
export interface RecordAcrossResultDto {
  paymentId: string;
  status: "POSTED" | "PENDING_APPROVAL";
  currency: string;
  /** Applied now (posted) or as previewed (pending — decided again at approval). */
  lines: Array<{ invoiceId: string; reference: string; amountMinor: number }>;
  /** Became (or will become) the pupil's credit. */
  excessMinor: number;
}

/** GET /payments/:id — one payment and where its money went. Finance only. */
export interface PaymentDetailDto {
  id: string;
  amountMinor: number;
  kind: string;
  method: string;
  status: string;
  reference: string | null;
  note: string | null;
  paidAt: Date;
  createdAt: Date;
  currency: string;
  recordedById: string;
  recordedByName: string | null;
  approvedByName: string | null;
  studentId: string;
  studentName: string | null;
  /** The invoice it was recorded against. */
  invoiceId: string;
  invoiceReference: string;
  /** Its receipts (money received only), oldest first: one ISSUED, plus any VOID. */
  receipts: ReceiptSummaryDto[];
  /** Proof of payment attached to it (6c), oldest first, and whether the reader may add some. */
  evidence: PaymentEvidenceDto[];
  canAddEvidence: boolean;
  /** A void of its receipt waiting for approval (6b), and whether the reader may ask for one. */
  pendingReceiptVoid: PendingReceiptVoidDto | null;
  canRequestReceiptVoid: boolean;
  /** Recorded across several invoices and still waiting — what it asked for. */
  allocationRequest: { invoiceIds: string[] | null; excessToCredit: boolean } | null;
  /** Every allocation row, oldest first — the history, reversals included. */
  allocations: Array<{
    id: string;
    invoiceId: string;
    invoiceReference: string;
    amountMinor: number;
    reversesId: string | null;
    reason: string | null;
    allocatedByName: string | null;
    createdAt: Date;
  }>;
  /** Net applied per invoice now — the sum of the rows above per invoice. */
  applied: Array<{
    invoiceId: string;
    invoiceReference: string;
    invoiceStatus: string;
    netMinor: number;
    /** What a move could take off this invoice: the payment's share, but never
     *  more than the invoice's own net paid (a refund or a move to credit
     *  already taken off it), less what open refunds hold. 0 means nothing can
     *  move from here. */
    movableMinor: number;
  }>;
  /** The one move of this payment awaiting a fee approver, if any. */
  pendingReallocation: { requestId: string; summary: string; requestedByName: string | null; requestedAt: Date } | null;
  /** Open invoices of the same pupil and currency its money could be moved to. */
  moveTargets: Array<{ invoiceId: string; reference: string; dueDate: Date; outstandingMinor: number }>;
  /** Whether THIS caller may ask for a move (fee.manage, payment posted). */
  canRequestMove: boolean;
}

export interface PendingPaymentDto {
  id: string;
  amountMinor: number;
  kind: string;
  method: string;
  invoiceId: string;
  /**
   * When it was recorded — i.e. how long the family has been waiting.
   *
   * The queue is worked oldest-first, and an approver cannot act on that
   * without seeing the wait: "recorded 14 months ago" and "recorded today" are
   * different decisions. The row has always carried this on the wire (the
   * service returns the payment row); the DTO simply did not declare it, so no
   * screen could use it.
   */
  createdAt: Date;
  /**
   * The INVOICE's currency — a payment carries none of its own. The queue
   * printed every amount in the school's currency, so a USD payment on a
   * Stripe-billed invoice read as naira to the person asked to countersign it.
   */
  currency: string;
  invoiceReference: string;
  /** Recorded across several of a pupil's invoices (stage 5b): where it goes
   *  is decided at approval — the approver opens the payment to see the ask. */
  across: boolean;
  /** The bank / teller reference the recorder typed (it was always on the wire). */
  reference: string | null;
  /** Another payment already carrying the same reference (stage 6c) — the
   *  recorder confirmed it is different; the approver decides. Null if none. */
  referenceUsedBy: ReferenceUseDto | null;
  /** Pieces of proof of payment attached (6c) — opened on the payment's page. */
  evidenceCount: number;
}

/**
 * A page of the maker-checker approver queue.
 *
 * The queue was `createdAt DESC, take: 200` with no count, under a docstring
 * claiming "ALL PENDING_APPROVAL payments". A pending payment is money a family
 * has handed over that has NOT moved the invoice balance, and it is pending
 * because nobody has dealt with it — so the backlog is bounded by what the
 * school never approved, which grows. Measured on a five-year backlog of 901:
 * 200 returned, reaching back only to 2023-09-10, 78% of the money awaiting a
 * second signature invisible.
 *
 * Ordered OLDEST FIRST now: a queue is worked from the front, and the cap then
 * drops the most recent arrival rather than the longest wait.
 *
 * There is deliberately NO money total here — a payment's currency lives on its
 * invoice, so a `_sum` over the queue would add naira to pounds.
 */
export interface PendingPaymentPageDto {
  items: PendingPaymentDto[];
  /** Every payment awaiting approval, counted in SQL. */
  total: number;
  shown: number;
  page: number;
  pageSize: number;
}

export interface FeeItemDto {
  id: string;
  name: string;
  amountMinor: number;
  currency: string;
}

export interface FeeReportBucketDto {
  count: number;
  amountMinor: number;
}

export interface FeeTotalsDto {
  invoicedMinor: number;
  collectedMinor: number;
  outstandingMinor: number;
}

/** Everything the receivables report says about ONE currency. */
export interface FeeCurrencyReportDto {
  currency: string;
  totals: FeeTotalsDto;
  aging: {
    current: FeeReportBucketDto;
    d1_30: FeeReportBucketDto;
    d31_60: FeeReportBucketDto;
    d60plus: FeeReportBucketDto;
  };
}

/**
 * Receivables aging + collection, SPLIT BY CURRENCY.
 *
 * An invoice carries its own currency (a school bills USD through Stripe
 * alongside its local currency) and a payment inherits its invoice's, so a
 * single `SUM("totalMinor")` adds kobo to cents and the screen puts one symbol
 * in front of the result. `totals`/`aging` are the SCHOOL's-currency block —
 * unchanged for the schools that bill in one currency, which is nearly all of
 * them — and `byCurrency` carries every block the ledger holds, the school's
 * first.
 */
export interface FeeReportDto {
  scope: "school" | "none";
  /** The school's own currency: what `totals` and `aging` are denominated in. */
  currency?: string;
  totals?: FeeTotalsDto;
  aging?: FeeCurrencyReportDto["aging"];
  byCurrency?: FeeCurrencyReportDto[];
  /** `amountMinor` is the school's-currency figure; `byCurrency` has the rest. */
  pendingApprovals?: { count: number; amountMinor: number; byCurrency: Array<{ currency: string; count: number; amountMinor: number }> };
}

/** The school's fee SETTLEMENT posture (Paystack split). Never carries the
 *  full account number — display fields only. */
/**
 * A money-control change waiting for a second fee approver (security findings
 * F9/F21) — shown on the card it would change, so nobody mistakes "requested"
 * for "done", and the approver sees what they are being asked to sign.
 */
export interface PendingMoneyControlDto {
  requestId: string;
  summary: string;
  requestedById: string;
  requestedByName: string | null;
  requestedAt: Date;
}

export interface SettlementAccountDto {
  /** True once a subaccount exists — fee charges then split to the school's bank. */
  configured: boolean;
  /** A requested change of account, not yet approved. Null when none. */
  pendingChange?: PendingMoneyControlDto | null;
  /**
   * An APPROVED change still being applied to the payment provider — it is
   * applied after the approval commits and retried until it lands. FAILED is
   * being retried (Retry now applies it at once); REJECTED is the provider's
   * definite no: nothing changed, and the school asks again. Null when none.
   */
  applyingChange?: { status: "PENDING" | "FAILED" | "REJECTED"; accountLast4: string; lastError: string | null; attempts: number; approvedAt: Date } | null;
  /**
   * Whether this school can be set up at all, and if not, why — in words a
   * school can act on.
   *
   * Every school used to be shown the same picker, filled with NIGERIAN banks
   * whatever country it was in, and an account-number box that only accepted a
   * Nigerian NUBAN. A school in Accra could work through the whole form and
   * never succeed, with nothing on screen explaining why. Saying it up front is
   * the difference between a form and a dead end.
   */
  countryName: string | null;
  /** What to type: "10-digit NUBAN", "bank account number". */
  accountLabel: string | null;
  /** Null when settlement is available here. */
  blockedReason: string | null;
  /**
   * The school's own fee currency, and whether the platform's Paystack account
   * can actually charge it.
   *
   * A different question from whether Paystack supports the currency: verified
   * live, an account enabled only for NGN answers `403 Currency not supported
   * by merchant` for GHS, KES, ZAR and USD alike. The platform's static list
   * said otherwise, so those charges were routed here and the parent met a raw
   * gateway refusal at checkout. Null when it could not be determined.
   */
  feeCurrency: string | null;
  merchantCanChargeCurrency: boolean | null;
  bankCode: string | null;
  bankName: string | null;
  accountLast4: string | null;
  subaccountCode: string | null;
  /** Who bears the platform's online-payment convenience fee for THIS school
   *  (null = the platform-wide default applies). */
  feeBearer: "PARENT" | "SCHOOL" | null;
  /** The platform fee that would apply to a sample ₦10,000 payment — shown to
   *  the school so the bearer choice is an informed one. */
  sampleFeeMinor: number;
  /**
   * Parents' money that landed in the PLATFORM's gateway account because this
   * school had no settlement subaccount when the charge was made.
   *
   * The invoices are correctly PAID — the parents did pay — but the cash is the
   * platform's to release. Before this existed, that debt was recorded nowhere
   * and a school could go on collecting into someone else's balance believing
   * it had been paid. Surfaced so it is a visible balance rather than a silent
   * loss.
   *
   * PER CURRENCY, each in its INVOICES' currency. This was one
   * `heldByPlatformMinor` summed across every currency and printed in the
   * school's own — kobo added to cents — while the operator's view of the very
   * same balance was already per currency. Empty = nothing held.
   */
  held: SettlementHeldDto[];
}

/** Returned by the pay-online init so the payer sees the full charge before the
 *  gateway redirect. */
export interface InvoicePayInitDto {
  authorizationUrl: string;
  reference: string;
  /** The invoice balance being settled. */
  invoiceAmountMinor: number;
  /** Platform convenience fee (0 when none / school-borne). */
  feeMinor: number;
  /** What the payer's card is actually charged. */
  chargedMinor: number;
  /** The payment attempt recorded BEFORE the provider was asked (stage 4). */
  attemptId: string;
  /** True when a still-open checkout for the same payment was handed back
   *  instead of opening a second one (a double click, a second tab, a retry
   *  carrying the same Idempotency-Key). */
  reused: boolean;
}

export const PAYMENT_ATTEMPT_STATUSES = ["CREATED", "PENDING", "SUCCEEDED", "FAILED"] as const;
export type PaymentAttemptStatusValue = (typeof PAYMENT_ATTEMPT_STATUSES)[number];

/** One online payment attempt on an invoice, as the invoice page shows it. */
export interface PaymentAttemptDto {
  id: string;
  reference: string;
  provider: string;
  currency: string;
  invoiceAmountMinor: number;
  chargedMinor: number;
  status: PaymentAttemptStatusValue;
  /** DERIVED, never stored: a PENDING attempt past its window was abandoned
   *  by the payer — it still settles if money arrives. */
  abandoned: boolean;
  failureReason: string | null;
  payerName: string | null;
  paymentId: string | null;
  createdAt: Date;
  settledAt: Date | null;
}

/** Gateway dispute lifecycle: OPEN -> RESPONDED (staff recorded evidence) ->
 *  WON/LOST (gateway resolution via webhook). */
export type DisputeStatus = "OPEN" | "RESPONDED" | "WON" | "LOST";

/** A gateway chargeback/dispute against an online payment (server form —
 *  the web consumes Serialized<PaymentDisputeDto>). */
export interface PaymentDisputeDto {
  id: string;
  /** Gateway's dispute id (idempotency/update key for webhook events). */
  gatewayDisputeId: string;
  /** The disputed charge's gateway reference. */
  transactionReference: string;
  /** The disputed POSTED payment / its invoice, when the reference resolved. */
  paymentId: string | null;
  invoiceId: string | null;
  amountMinor: number;
  currency: string;
  /** Gateway category (e.g. "chargeback", "fraud"). */
  category: string | null;
  status: DisputeStatus;
  gatewayStatus: string | null;
  /** Evidence deadline — respond before this or lose by default. */
  dueAt: Date | null;
  responseNote: string | null;
  respondedAt: Date | null;
  resolution: string | null;
  resolvedAt: Date | null;
  /** A LOST fee dispute taken off the bills (stage 7b): the reversing payment,
   *  how much the bills took, and when — null while nothing was reversed. */
  reversalPaymentId: string | null;
  reversedMinor: number | null;
  reversedAt: Date | null;
  createdAt: Date;
}

/**
 * A page of disputes, plus the school-wide count of OPEN ones.
 *
 * The list was the most-recent 200 with no filter and no way past them, on a
 * table the controller's own comment calls permanent — rls/78 grants no DELETE.
 * Worse than the truncation was what the page did with it: the "N open disputes
 * awaiting a response" banner was a MEMORY filter over those 200, ordered
 * newest-first. Disputes that stay OPEN are the ones nobody has answered, they
 * age, and ordering newest-first drops the oldest off the end — so the rows the
 * count existed to surface were exactly the rows it could not see. An unanswered
 * dispute is lost by default, which is money.
 *
 * `openTotal` is therefore counted in SQL and is school-wide — deliberately NOT
 * narrowed by the current filter, because it answers "is anything waiting on
 * us", not "how many did I just search for".
 */
export interface PaymentDisputePageDto {
  items: PaymentDisputeDto[];
  /** Matching the filter, not the page. */
  total: number;
  page: number;
  pageSize: number;
  /** OPEN disputes school-wide, whatever the current filter is. */
  openTotal: number;
}

/** A student's dedicated NUBAN (virtual bank account) for fee transfers. */
export interface VirtualAccountDto {
  studentId: string;
  accountNumber: string;
  bankName: string;
  active: boolean;
  createdAt: Date;
}

/** One tranche of an invoice payment plan; state DERIVED from cumulative paid. */
export interface InstallmentDto {
  seq: number;
  dueDate: Date;
  amountMinor: number;
  state: "PAID" | "DUE" | "OVERDUE" | "UPCOMING";
}

export interface PaymentPlanDto {
  invoiceId: string;
  tranches: InstallmentDto[];
  /**
   * What the bill is NOW, and what the plan was written against.
   *
   * A plan's tranches must sum exactly to the invoice total, and that is checked
   * once — when the plan is set. Three live paths change an invoice afterwards:
   * an approved DISCOUNT or WAIVER posts a negative line item, and the late-fee
   * sweep and a library fine each append a positive one. Nothing re-checked the
   * plan, so it silently stopped describing the bill.
   *
   * Both totals are reported because the two directions fail differently and a
   * family has to be able to tell which happened.
   */
  invoiceTotalMinor: number;
  plannedTotalMinor: number;
  /** False when the plan no longer sums to the bill — ask the office to revise it. */
  coversInvoice: boolean;
}

/** Append-only credit-ledger entry (positive = credit in, negative = applied). */
export interface CreditEntryDto {
  id: string;
  deltaMinor: number;
  /** The currency these minor units are in — resolved, never null on the wire. */
  currency: string;
  reason: string;
  reference: string | null;
  note: string | null;
  createdAt: Date;
}

/**
 * A pupil's fee credit, SPLIT BY CURRENCY.
 *
 * There is no FX rate in this platform, so credit in one currency cannot be
 * spent on an invoice in another and a single total would be a sum over two
 * kinds of money. `balanceMinor` is the balance in `currency` (the school's
 * own) — which is the whole of it for the schools that bill in one currency —
 * and `balances` carries every bucket the ledger holds. A reader may only put a
 * currency symbol in front of a figure it took from `balances`.
 */
export interface CreditBalanceDto {
  studentId: string;
  /** The school's own currency: what `balanceMinor` is denominated in. */
  currency: string;
  balanceMinor: number;
  balances: Array<{ currency: string; balanceMinor: number }>;
  entries: CreditEntryDto[];
  /** Whether paying ahead ONLINE is open: only once the school has a settlement
   *  account, since a prepayment is the school's money and must be split to it. */
  prepayOnline: boolean;
  /** Whether THIS reader may pay ahead: the pupil or a linked guardian only —
   *  never staff by role (api fees/payer.ts). Optional for older responses. */
  payer?: boolean;
}

/** A maker-checker discount/waiver on an invoice. */
export interface InvoiceAdjustmentDto {
  id: string;
  invoiceId: string;
  kind: "DISCOUNT" | "WAIVER";
  amountMinor: number;
  reason: string;
  status: "PENDING_APPROVAL" | "APPROVED" | "REJECTED";
  requestedById: string;
  approvedById: string | null;
  /** The credit-note number it was given on approval (`CN-2026-000014`) —
   *  decision D3: the adjustment IS the correction document. Null while
   *  pending or when rejected. */
  creditNoteNumber: string | null;
  approvedAt: Date | null;
  createdAt: Date;
}

/**
 * Per-school money policy, in the SCHOOL's own currency (0 flat late fee =
 * disabled).
 *
 * The two nullable fields were platform constants written in kobo and applied
 * to every school whatever its currency. NULL means "not set", and the two
 * resolve in opposite directions — see `effectivePaymentApprovalThresholdMinor`
 * and `effectiveLibraryFinePerDayMinor`. `currency` rides along so the screen
 * can label the boxes with the unit the figures are actually in.
 */
export interface LateFeeConfigDto {
  lateFeeFlatMinor: number;
  lateFeeGraceDays: number;
  /** Payments at or above this need a second approver. Null = not set. */
  paymentApprovalThresholdMinor: number | null;
  /** Overdue library fine per day. Null = not set. */
  libraryFinePerDayMinor: number | null;
  /** What the figures above are denominated in. */
  currency: string;
  /** The threshold actually in force, once the fail-safe has been applied —
   *  so the screen never has to re-derive the rule and disagree with the API. */
  effectiveApprovalThresholdMinor: number;
  /** The fine actually in force, likewise. */
  effectiveLibraryFinePerDayMinor: number;
  /** A requested RAISE of the threshold, not yet approved. Null when none. */
  pendingThresholdChange?: PendingMoneyControlDto | null;
}

/**
 * What a save SENDS. Deliberately not the read shape: `currency` and the two
 * `effective*` fields are DERIVED, and accepting them on a write would let a
 * caller assert a threshold that is not the one being enforced.
 */
export interface LateFeeConfigInput {
  lateFeeFlatMinor: number;
  lateFeeGraceDays: number;
  /** null CLEARS it back to the fail-safe; undefined leaves it unchanged. */
  paymentApprovalThresholdMinor?: number | null;
  libraryFinePerDayMinor?: number | null;
}

// =============================================================================
// The platform paying a school what it collected on its behalf
// =============================================================================
// A payment made before the school registered a settlement bank lands in the
// PLATFORM's gateway account. The invoice is correctly PAID and the cash is the
// platform's to hand over — and the only instruction the product could offer was
// "contact support to have this released", so the balance could only ever go up.
//
// A release does NOT move money; a person does that at a bank. It RECORDS the
// transfer — amount, the bank's own reference, date — and stamps the held
// payments it covers, so the balance falls because specific payments were
// discharged rather than because a total was edited.
export interface SettlementReleaseDto {
  id: string;
  amountMinor: number;
  currency: string;
  /** How many held charges (bill payments and other receipts) this discharged. */
  paymentCount: number;
  /** The bank's reference for the transfer. */
  reference: string;
  note: string | null;
  releasedAt: Date;
}

/**
 * What kind of school money the platform is holding. A bill payment is a
 * `payment` row; the others are `platform_held_receipt` rows — the school's
 * money that is not a bill payment, taken while it could not be split to the
 * school's own account.
 */
export type HeldMoneySource = "INVOICE_PAYMENT" | "PREPAYMENT" | "TRANSFER_TO_CREDIT" | "ADMISSION_FORM_FEE";

/** How each kind reads to the people owed it and the people paying it over. */
export const HELD_MONEY_SOURCE_LABELS: Record<HeldMoneySource, { one: string; many: string }> = {
  INVOICE_PAYMENT: { one: "bill payment", many: "bill payments" },
  PREPAYMENT: { one: "prepayment", many: "prepayments" },
  TRANSFER_TO_CREDIT: { one: "bank transfer to credit", many: "bank transfers to credit" },
  ADMISSION_FORM_FEE: { one: "admission form fee", many: "admission form fees" },
};

/** What is still owed in ONE currency. */
export interface SettlementHeldDto {
  currency: string;
  amountMinor: number;
  /** Every charge held in this currency, of every kind. */
  paymentCount: number;
  /** What the amount is made of, by kind — summed within this currency only. */
  sources: Array<{ source: HeldMoneySource; count: number; amountMinor: number }>;
}

export interface SettlementHoldingDto {
  schoolId: string;
  /**
   * Still owed, PER CURRENCY: platform-settled payments not yet covered by a
   * release. Empty when nothing is held.
   *
   * // GOTCHA: this used to be a scalar `heldMinor` plus a `currency` that went
   * NULL when the payments spanned more than one — so the amount was kobo added
   * to cents and the screen printed it under the platform's own symbol.
   * Measured live on the demo tenant, which already had both: `heldMinor
   * 2330000, currency null`, rendered "Holding ₦23,300.00", where the truth was
   * ₦22,000.00 AND $1,300.00. A payment inherits its INVOICE's currency and
   * this platform bills USD through Stripe beside a school's local rail, so a
   * mixed holding is ordinary, not a corner case. The card even warned "held in
   * more than one currency" directly BELOW the wrong total.
   *
   * The release path was already per-currency and correct; only the READ added
   * them up — and because `currency` was null the release control was hidden,
   * so a mixed school's money could not be handed over through the product at
   * all.
   */
  held: SettlementHeldDto[];
  /** Most recent first — a PAGE of the history, not all of it. */
  releases: SettlementReleaseDto[];
  /**
   * Every release on record, counted in SQL.
   *
   * The list was capped at 50 newest-first with no count, and the operator card
   * then printed "{releases.length} release(s) on record" from that array.
   * Measured on a school five years into monthly settlement: 60 releases held,
   * 50 returned, the card claiming 50 — and 15,550,000 minor units of platform
   * payments unaccounted for, reaching back no further than 2022-09-03. This is
   * the record of money the PLATFORM PAID a school; being quietly short by ten
   * months of it is a reconciliation problem, not a display one.
   */
  releaseTotal: number;
  /**
   * What has actually been paid out, PER CURRENCY — the figure the card was
   * reaching for when it summed the array.
   *
   * Per currency for the same reason `held` is: a payment inherits its
   * invoice's currency, this platform bills USD beside a school's local rail,
   * and adding kobo to cents is the one thing the money rules forbid.
   */
  releasedTotals: Array<{ currency: string; amountMinor: number; paymentCount: number }>;
}

/**
 * The two states a commission can be in.
 *
 * These existed only as string literals in the schema default and in
 * `markCommissionPaid`, so the operator's "who do we still owe" filter had
 * nothing to validate against. A typo'd status on a money ledger must be
 * refused, not silently read as "everything".
 */
export const AGENT_COMMISSION_STATUSES = ["ACCRUED", "PAID_OUT"] as const;
export type AgentCommissionStatus = (typeof AGENT_COMMISSION_STATUSES)[number];

/** One accrued or settled agent commission, with the school it came from. */
export interface AgentCommissionDto {
  id: string;
  agentId: string;
  /** Nested, matching the wire the operator panel already consumes. */
  agent: { name: string; code: string };
  schoolId: string;
  schoolName: string;
  paymentRef: string;
  amountMinor: number;
  currency: string;
  status: string;
  paidOutAt: Date | null;
  createdAt: Date;
}

/**
 * A page of the agent commission ledger — money the PLATFORM OWES PEOPLE.
 *
 * `listCommissions` returned the newest 200 across the whole fleet, with no
 * count, no page and no status filter, and `markCommissionPaid` takes an id
 * obtainable from nowhere else. Measured at 1,000 attributed schools over five
 * years (the UNIQUE(schoolId) rule makes one commission per school, so the
 * ledger grows with the fleet):
 *
 *     unpaid           687 commissions, 22,081,500 minor owed
 *     returned         200, of which 140 unpaid
 *     owed visible     4,484,500 of 22,081,500
 *     filter by status none
 *
 * So 547 unpaid commissions — and the agents behind them — could not be reached,
 * counted, or marked paid through the product at all.
 *
 * `owed` is grouped by currency and by status over the WHOLE ledger, never the
 * page: the operator's real question is "who do we still owe", and that must not
 * be answered from whatever fits on screen.
 */
export interface AgentCommissionPageDto {
  items: AgentCommissionDto[];
  /** Matching the current filter, counted in SQL. */
  total: number;
  shown: number;
  page: number;
  pageSize: number;
  /** Still accrued, per currency, over the whole ledger. */
  owed: Array<{ currency: string; amountMinor: number; count: number }>;
}

export const GATEWAY_EVENT_STATUSES = ["RECEIVED", "PROCESSING", "PROCESSED", "FAILED"] as const;
export type GatewayEventStatusValue = (typeof GATEWAY_EVENT_STATUSES)[number];

/** One webhook delivery in the operator's inbox (stage 4). The PAYLOAD is not
 *  sent: it can carry a payer's email and card details, and the decision an
 *  operator takes needs the type, the reference, the outcome and the reason. */
export interface GatewayEventRowDto {
  id: string;
  gateway: string;
  eventType: string;
  reference: string | null;
  schoolId: string | null;
  schoolName: string | null;
  /** Null = evidence only (mobile money, pre-inbox) — never replayable. */
  status: GatewayEventStatusValue | null;
  /** True when a PROCESSING event has not been touched for ten minutes: its
   *  process died, and it can be replayed. */
  stuck: boolean;
  attemptCount: number;
  receivedAt: Date;
  lastAttemptAt: Date | null;
  processedAt: Date | null;
  failureReason: string | null;
}

export interface GatewayEventPageDto {
  items: GatewayEventRowDto[];
  /** Matching the filter — not the page. */
  total: number;
  page: number;
  pageSize: number;
  /** Over the whole inbox, independent of the filter. */
  counts: { failed: number; stuck: number };
}

/**
 * What the PUBLIC receipt check answers (`GET /public/receipt/verify/:slug/:code`,
 * page `/verify/receipt/[slug]/[code]`). It shows what the document itself
 * carries, so a holder can COMPARE a forwarded or doctored PDF against the
 * school's own record — and nothing the document does not: no balance, no
 * payment history, no contact details.
 */
export interface ReceiptVerificationDto {
  schoolName: string;
  /** The issuing school's locale/timezone — a public page has no session to
   *  read a region from, and dates must read as the school wrote them. */
  schoolLocale: string;
  schoolTimezone: string;
  receiptNumber: string;
  /** ISSUED, or VOID with when — a voided receipt still answers, and says so. */
  status: "ISSUED" | "VOID";
  issuedAt: Date;
  voidedAt: Date | null;
  paidAt: Date;
  amountMinor: number;
  /** The payment's own currency. A total never travels without one. */
  currency: string;
  method: string;
  invoiceReference: string;
  studentName: string;
}

/** A payment's receipt as staff and families see it on the payment/invoice pages. */
export interface ReceiptSummaryDto {
  id: string;
  number: string;
  status: "ISSUED" | "VOID";
  issuedAt: Date;
  /** Grouped `ABCD-EFGH-JKMN`, as printed. */
  verificationCode: string;
  /** The public check page for it, `/verify/receipt/<school slug>/<code>`. */
  verifyPath: string;
  /** VOID only: when, why — the reason is office business, shown to staff. */
  voidedAt: Date | null;
  voidReason: string | null;
}

/** A receipt void waiting for a second signature (stage 6b). */
export interface PendingReceiptVoidDto {
  requestId: string;
  receiptNumber: string;
  /** True: a replacement with a new number and code is issued on approval. */
  reissue: boolean;
  reason: string;
  requestedByName: string | null;
  requestedAt: Date;
}

/**
 * Another payment that already carries the same bank / teller reference
 * (stage 6c). Recording a second one is refused until the recorder confirms it
 * is a different payment, and the approver is shown it beside the payment.
 */
export interface ReferenceUseDto {
  paymentId: string;
  reference: string;
  amountMinor: number;
  /** The invoice's currency — the amount is in it. */
  currency: string;
  paidAt: Date;
  status: string;
  invoiceReference: string;
  studentName: string | null;
  recordedByName: string | null;
}

/** One line of a desk's end-of-day totals — ONE currency, method, kind and status. */
export interface CashierDayTotalDto {
  currency: string;
  method: string;
  /** PAYMENT, or a REFUND keyed at the desk (counted separately, never netted). */
  kind: string;
  /** POSTED, PENDING_APPROVAL or REJECTED — what the till holds is not what has posted. */
  status: string;
  count: number;
  amountMinor: number;
}

export interface CashierDayPaymentDto {
  id: string;
  /** When it was keyed — the till's clock, not the date on the slip. */
  recordedAt: Date;
  paidAt: Date;
  amountMinor: number;
  currency: string;
  method: string;
  kind: string;
  status: string;
  reference: string | null;
  invoiceId: string;
  invoiceReference: string;
  studentName: string | null;
  receiptNumber: string | null;
}

/**
 * A desk's END OF DAY (stage 6c): the payments one person KEYED at the desk on
 * one school day — not money a rail settled — totalled per currency, method,
 * kind and status, never summed across currencies.
 */
export interface CashierDayDto {
  /** The school's calendar day, `YYYY-MM-DD`. */
  date: string;
  timezone: string;
  recorderId: string;
  recorderName: string | null;
  /** OWN: a cashier sees their own till only. OFFICE: any recorder's. */
  scope: "OWN" | "OFFICE";
  /** OFFICE: everyone who keyed a payment that day, with how many. */
  recorders: Array<{ id: string; name: string | null; count: number }>;
  totals: CashierDayTotalDto[];
  payments: { items: CashierDayPaymentDto[]; total: number; shown: number };
}

/** A piece of proof of payment (stage 6c) — finance read scope only. */
export interface PaymentEvidenceDto {
  id: string;
  fileName: string;
  /** As READ from the bytes at confirm. */
  contentType: string;
  sizeBytes: number;
  uploadedByName: string | null;
  createdAt: Date;
}

/** One entry on a pupil's account statement (stage 6d). */
export interface StatementLineDto {
  /** When it happened — a bill when issued, a payment when paid, a move when made. */
  at: Date;
  /** INVOICE | CHARGE (a later charge on a bill: a late fee) | CREDIT (a later
   *  reduction: a credit note) | CANCELLED | PAYMENT | REFUND | CREDIT_APPLIED |
   *  SCHOLARSHIP | MOVED (between this pupil's bills, or into credit). */
  kind: string;
  description: string;
  /**
   * What the money was FOR — the bill's purpose ("First Term · 2026/2027 —
   * Tuition, Books"), in the same words as every bill, email and PDF
   * (api fees/bill-facts.ts). A payment across several bills names each.
   * Null only for an entry tied to no bill.
   */
  purpose: string | null;
  invoiceReference: string | null;
  receiptNumber: string | null;
  /** Signed: + adds to what is owed, − reduces it. */
  amountMinor: number;
  /** What was owed after this entry, in this currency. */
  balanceMinor: number;
}

/** A pupil's account in ONE currency over the period. Never mixed with another. */
export interface StatementCurrencyDto {
  currency: string;
  /** Owed at the start of the period — everything before it, summed. */
  openingMinor: number;
  lines: StatementLineDto[];
  /** Owed at the end of the period. */
  closingMinor: number;
  /** The period's two legs: DEBITS (charges — what was added to what is owed)
   *  and CREDITS (payments, reductions, money moved off — what came off it).
   *  opening + debits − credits = closing, always. */
  debitsMinor: number;
  creditsMinor: number;
  /** Payments recorded but awaiting a second signature — NOT in the balance yet. */
  awaitingApprovalMinor: number;
  /** Credit held for the pupil in this currency (spent on a bill only when applied). */
  creditMinor: number;
}

/** A pupil's account statement (stage 6d) — staff, the pupil and their guardians. */
export interface StatementDto {
  studentId: string;
  studentName: string;
  schoolName: string;
  /** The school's postal address, when it has one — printed on the PDF. */
  schoolAddress?: string | null;
  /** The period, as the SCHOOL's calendar days. */
  from: string;
  to: string;
  timezone: string;
  currencies: StatementCurrencyDto[];
}

// --- Refund requests (finance stage 7a) --------------------------------------

/** One refund request, as the payment page and the refunds queue show it. */
export interface RefundRequestDto {
  id: string;
  number: string;
  status: string;
  paymentId: string;
  invoiceId: string;
  invoiceReference: string;
  studentId: string;
  studentName: string;
  amountMinor: number;
  currency: string;
  reason: string;
  destinationType: string;
  maskedDestination: string | null;
  requestedByName: string | null;
  requestedAt: Date;
  decidedByName: string | null;
  decidedAt: Date | null;
  processedByName: string | null;
  processedAt: Date | null;
  payoutMethod: string | null;
  payoutReference: string | null;
  failureReason: string | null;
  cancelReason: string | null;
}

/** What may still be refunded of a payment, per invoice it sits on. */
export interface RefundablePartDto {
  invoiceId: string;
  invoiceReference: string;
  refundableMinor: number;
  /** PAYMENT | INVOICE | NON_REFUNDABLE — which bound decided it. */
  limitedBy: string;
  reason: string;
}

/** The refund section of the payment page. */
export interface PaymentRefundsDto {
  currency: string;
  /** The payment is a POSTED payment received — the only kind refunded here. */
  refundable: boolean;
  /** Why not, when it is not (a refund itself, not posted, applied credit...). */
  notRefundableReason: string | null;
  parts: RefundablePartDto[];
  totalRefundableMinor: number;
  /** Of the payment, how much now sits in the pupil's credit — not refunded here. */
  inCreditMinor: number;
  requests: RefundRequestDto[];
  canRequest: boolean;
  canProcess: boolean;
}

/** The refunds queue: one status at a time, OLDEST FIRST, counted. */
export interface RefundQueuePageDto {
  status: string;
  items: RefundRequestDto[];
  total: number;
  page: number;
  pageSize: number;
  /** Per status, over the whole school — a summary the page filter cannot narrow. */
  counts: Record<string, number>;
}

// --- Settlements (finance stage 7c) ------------------------------------------

/** One settlement, as the list shows it. Totals are of ITS lines, in ITS currency. */
export interface SettlementDto {
  id: string;
  provider: string;
  providerSettlementId: string;
  /** The day the provider says it paid — a calendar day. */
  settledOn: Date;
  currency: string;
  grossMinor: number;
  feeMinor: number;
  netMinor: number;
  source: string;
  lineCount: number;
  /** Lines in each match status (only statuses present). */
  matchCounts: Record<string, number>;
  /** The total the PROVIDER reported (pulled settlements only). */
  reportedTotalMinor: number | null;
  /** Does it equal the lines' gross or their net? null when there is none to
   *  compare. false is shown, never resolved by choosing one. */
  totalsAgree: boolean | null;
  importedByName: string | null;
  createdAt: Date;
}

export interface SettlementPageDto {
  items: SettlementDto[];
  total: number;
  page: number;
  pageSize: number;
  /** Across EVERY settlement of the school, per match status — the figure the
   *  page's filter cannot narrow. */
  lineCounts: Record<string, number>;
}

/** One settled charge, and what it turned out to be. */
export interface SettlementLineDto {
  id: string;
  providerReference: string;
  amountMinor: number;
  feeMinor: number;
  netMinor: number;
  matchStatus: string;
  expectedMinor: number | null;
  /** expected − settled, when both are known and differ. */
  differenceMinor: number | null;
  paymentId: string | null;
  invoiceReference: string | null;
  studentName: string | null;
  /** The line's reconciliation case (stage 7d): the live one, else the latest. */
  caseId: string | null;
  caseNumber: string | null;
  caseStatus: string | null;
}

export interface SettlementDetailDto {
  settlement: SettlementDto;
  lines: SettlementLineDto[];
  total: number;
  page: number;
  pageSize: number;
}

/** The outcome of a CSV import — said in full, including what was not done. */
export interface SettlementImportResultDto {
  importId: string;
  /** The same file was imported before: nothing was done again. */
  alreadyImported: boolean;
  settlementsCreated: number;
  /** Settlements in the file the school already holds (by provider id) — skipped, named. */
  settlementsSkipped: string[];
  linesImported: number;
  matchCounts: Record<string, number>;
  /** Reconciliation cases opened for this file's exception lines (stage 7d). */
  casesOpened: number;
  /** Not-yet-settled payments this file covers, held for a second fee
   *  approver's confirmation rather than closed on the importer's word. */
  awaitingConfirmation: number;
  /** What happened to them, in a sentence — including when no second approver exists. */
  confirmationNote: string | null;
  /** A file with any error is imported not at all. */
  errors: Array<{ line: number; message: string }>;
}

/** A provider settlement the daily pull refused to record (stage 7c) —
 *  platform operator only; it may name other schools' charges. */
export interface SettlementHoldDto {
  id: string;
  provider: string;
  providerSettlementId: string;
  schoolId: string | null;
  schoolName: string | null;
  /** FOREIGN_LINES | UNKNOWN_SUBACCOUNT | MIXED_CURRENCY */
  reason: string;
  detail: Record<string, unknown>;
  createdAt: Date;
  resolvedAt: Date | null;
}

/** One page of held settlements, with how many there are — a list that only
 *  grows (resolved holds are kept for the record) is paged, never capped. */
export interface SettlementHoldPageDto {
  items: SettlementHoldDto[];
  total: number;
  page: number;
  pageSize: number;
}

/** A card payment the provider has not yet been seen to settle (stage 7c). */
export interface UnsettledPaymentDto {
  paymentId: string;
  reference: string | null;
  amountMinor: number;
  currency: string;
  paidAt: Date;
  invoiceReference: string;
  studentName: string;
  /** Its live "not yet settled" case, once somebody has opened one (stage 7d). */
  caseId: string | null;
  caseNumber: string | null;
}

export interface UnsettledPaymentPageDto {
  /** False until the school's first settlement has been PULLED: before that,
   *  every card payment would look unsettled, which says nothing. */
  active: boolean;
  /** Payments from this day are checked (the first pulled settlement's day). */
  since: Date | null;
  /** A payment counts once it is older than this — the provider pays in days. */
  graceDays: number;
  /** Only the last this-many days are checked: the live view is about money
   *  that should have arrived recently; an older gap is a reconciliation case. */
  windowDays: number;
  items: UnsettledPaymentDto[];
  total: number;
  page: number;
  pageSize: number;
}

// --- Reconciliation cases (finance stage 7d) -----------------------------------

/** One reconciliation case. The figures are what was found when it opened and
 *  never change; ownership and the outcome do. */
export interface ReconCaseDto {
  id: string;
  /** RC-<year>-<n>, from the school's own sequence. */
  number: string;
  /** A RECON_CASE_TYPES value. */
  type: string;
  /** A RECON_CASE_STATUSES value. */
  status: string;
  currency: string;
  expectedMinor: number | null;
  actualMinor: number;
  /** The money needing explanation — never negative (see reconCaseFigures). */
  differenceMinor: number;
  reason: string;
  /** The provider's reference for the charge (or our payment's, if unsettled). */
  reference: string | null;
  settlementId: string | null;
  /** The day the provider paid — a calendar day. */
  settledOn: Date | null;
  paymentId: string | null;
  invoiceReference: string | null;
  studentName: string | null;
  assignedToId: string | null;
  assignedToName: string | null;
  assignedAt: Date | null;
  /** A RECON_RESOLUTIONS or RECON_SYSTEM_RESOLUTIONS value, once closed. */
  resolution: string | null;
  resolutionNote: string | null;
  resolvedByName: string | null;
  resolvedAt: Date | null;
  /** A write-off is awaiting a second fee approver. */
  writeOffPending: boolean;
  /** The school is short of money on it (`reconCaseIsShortfall`): closing it,
   *  however it ended, is decided by a different fee approver. */
  closeNeedsApprover: boolean;
  writeOffRequestId: string | null;
  /** Whole days since it was opened (or until it was closed). */
  ageDays: number;
  createdAt: Date;
}

export interface ReconCasePageDto {
  /** "open" (OPEN + ASSIGNED, oldest first — a queue) or "closed" (newest
   *  closed first — a record). */
  view: "open" | "closed";
  items: ReconCaseDto[];
  /** Matching cases — for the closed view, those closed in `year`. */
  total: number;
  page: number;
  pageSize: number;
  /** CLOSED view only: the closed record is read a year at a time (the school's
   *  calendar year), so neither the page nor its count grows with the school's
   *  age. Defaults to the year of the most recent close; null when none. */
  year: number | null;
  /** The years any case was closed in, oldest and newest — for the year picker. */
  firstYear: number | null;
  lastYear: number | null;
}

/** The money in one ageing bucket, per currency — never summed across them. */
export interface ReconAgeingDto {
  /** A RECON_AGEING_BUCKETS key. */
  bucket: string;
  label: string;
  count: number;
  amounts: Array<{ currency: string; minor: number }>;
}

/** The reconciliation dashboard's figures — over EVERY open case of the school,
 *  never narrowed by the list's filter below them. */
export interface ReconSummaryDto {
  open: number;
  assigned: number;
  unassigned: number;
  /** Assigned to the reader. */
  mine: number;
  writeOffsPending: number;
  /** Open cases per type (only types present). */
  byType: Record<string, number>;
  ageing: ReconAgeingDto[];
  oldestOpenAt: Date | null;
  /** Closed in the last 30 days, resolved and written off. */
  closedLast30: number;
  writtenOffLast30: number;
}

export interface ReconCaseDetailDto {
  case: ReconCaseDto;
  /** The settled line, when the case is about one. */
  line: {
    providerReference: string;
    amountMinor: number;
    feeMinor: number;
    matchStatus: string;
    provider: string;
    providerSettlementId: string;
  } | null;
  /** The reader may assign, resolve and ask for a write-off. */
  canManage: boolean;
}

/** Somebody a case can be given to: still here, and able to work it. */
export interface ReconAssigneeDto {
  id: string;
  name: string;
}

// --- A pupil's fees at a glance (finance stage 8a) -----------------------------

/** One child's money, per currency (see summarisePupilFees). */
/**
 * A form class's fee status, for its teacher (stage 8e, decision D4): one
 * yes/no per pupil on the roll — never an amount, a bill or a currency. "Not
 * yet due" is not overdue, and money recorded and awaiting the school's
 * approval already counts as paid, exactly as the family's own summary says.
 */
export interface ClassFeeStatusDto {
  classId: string;
  pupils: Array<{ studentId: string; feesOverdue: boolean }>;
}

export interface PupilFeeSummaryDto {
  studentId: string;
  studentName: string;
  /** "Paid recently" covers this many days back from the school's today. */
  paidWindowDays: number;
  currencies: Array<{
    currency: string;
    outstandingMinor: number;
    overdueMinor: number;
    notYetDueMinor: number;
    pendingMinor: number;
    paidRecentlyMinor: number;
    creditMinor: number;
    openInvoices: number;
    overdueInvoices: number;
    /** `dueOn` is a calendar day, YYYY-MM-DD. */
    nextDue: { invoiceId: string; reference: string; dueOn: string; outstandingMinor: number } | null;
  }>;
}

/** A child's open bills, for a family choosing what to pay in one checkout (8b). */
export interface FamilyBillsDto {
  studentId: string;
  studentName: string;
  bills: Array<{
    invoiceId: string;
    reference: string;
    currency: string;
    /** A calendar day, YYYY-MM-DD. */
    dueOn: string;
    totalMinor: number;
    paidMinor: number;
    /** Recorded and awaiting the school's approval — shown, not deducted. */
    pendingMinor: number;
    /** What a checkout charges for it: the total less what is paid. */
    toPayMinor: number;
  }>;
  /** The most bills one checkout may cover. */
  maxPerCheckout: number;
}

// --- A family's question about a bill or a payment (finance stage 8c) -----------

export interface FeeQueryMessageDto {
  id: string;
  body: string;
  /** True when a guardian or the pupil wrote it; false for the school. */
  fromFamily: boolean;
  authorName: string | null;
  createdAt: Date;
}

export interface FeeQueryDto {
  id: string;
  /** FQ-<year>-<n>, from the school's own sequence. */
  number: string;
  /** A FEE_QUERY_CATEGORIES value. */
  category: string;
  /** A FEE_QUERY_STATUSES value. */
  status: string;
  studentId: string;
  studentName: string | null;
  invoiceId: string | null;
  invoiceReference: string | null;
  paymentId: string | null;
  raisedByName: string | null;
  assignedToName: string | null;
  /** The first message, for the list. */
  preview: string;
  messageCount: number;
  lastMessageAt: Date;
  /** Whole days since it was raised (or until it closed). */
  ageDays: number;
  createdAt: Date;
  closedAt: Date | null;
}

export interface FeeQueryDetailDto {
  query: FeeQueryDto;
  messages: FeeQueryMessageDto[];
  /** The reader may answer as the school (fee.manage, finance office). */
  canAnswer: boolean;
  /** The reader is the family (may reply and close their own question). */
  isFamily: boolean;
}

export interface FeeQueryPageDto {
  /** "open" (OPEN + ANSWERED, oldest first for the office) or "closed". */
  view: "open" | "closed";
  items: FeeQueryDto[];
  total: number;
  page: number;
  pageSize: number;
  /** Office view only: waiting on the school (OPEN), across every page. */
  waitingOnSchool: number | null;
  /** Office CLOSED view only: read a school calendar year at a time (the
   *  record only grows); defaults to the year of the latest close. */
  year: number | null;
  firstYear: number | null;
  lastYear: number | null;
}

// --- The finance reports (plan §12, stage 8d) -----------------------------------

export interface FinanceReportPageDto {
  key: string;
  title: string;
  /** The period asked for (YYYY-MM-DD, the school's calendar), null for "as at". */
  from: string | null;
  to: string | null;
  /** When an "as at" report was read. */
  asAt: Date;
  /** One page of rows, in the report's own order. Values: string | number | null. */
  rows: Array<Record<string, string | number | null>>;
  total: number;
  page: number;
  pageSize: number;
  /** Over EVERY matching row, per currency — never the page on screen. */
  totals: Array<{ currency: string; rows: number; values: Record<string, number> }>;
}

/** The longest bill search (number, pupil name or admission number) — the
 *  same bound in the box and at the API. */
export const INVOICE_SEARCH_MAX = 80;

/** What a stranger holding a statement of account sees when they scan its QR. */
export interface StatementVerificationDto {
  schoolName: string;
  schoolLocale: string;
  schoolTimezone: string;
  studentName: string;
  /** The period the statement covers, as the school's calendar days. */
  from: string;
  to: string;
  issuedAt: Date;
  /** The figures the statement printed, per currency. */
  currencies: Array<{ currency: string; openingMinor: number; debitsMinor: number; creditsMinor: number; closingMinor: number }>;
}
