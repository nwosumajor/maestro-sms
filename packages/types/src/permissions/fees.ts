// =============================================================================
// Fees / Billing — permission constants (single source of truth)
// =============================================================================
// Coarse permissions gate the ENDPOINTS; relationship scoping (parent -> their
// children's invoices, student -> own, finance staff/board -> all) narrows the
// ROWS in FeesService, backstopped by RLS. Money is integer MINOR units.
// =============================================================================

export const PAYMENT_METHODS = [
  "CASH",
  "BANK_TRANSFER",
  "CARD",
  "MOBILE_MONEY",
  "OTHER",
] as const;
export type PaymentMethodValue = (typeof PAYMENT_METHODS)[number];

export const INVOICE_STATUSES = [
  "DRAFT",
  "ISSUED",
  "PARTIALLY_PAID",
  "PAID",
  "CANCELLED",
] as const;
export type InvoiceStatusValue = (typeof INVOICE_STATUSES)[number];

export const FEES_PERMISSIONS = {
  /** Read fee items / invoices / payments (rows narrowed by relationship). */
  FEE_READ: "fee.read",
  /** Manage the catalog, issue/cancel invoices, record payments. Finance staff. */
  FEE_MANAGE: "fee.manage",
  /** Approve/reject high-value or refund payments (the "checker"; must differ
   *  from the recorder). principal / school_admin — NOT the accountant. */
  FEE_APPROVE: "fee.approve",
  /** Trigger the cross-tenant gateway reconciliation sweep (privileged,
   *  account-wide — super_admin only, like billing.dunning.run). */
  FEE_RECONCILE_RUN: "fee.reconcile.run",
  /**
   * RECORD a manual payment (cash, POS, a teller slip) — and nothing else.
   *
   * The cashier's permission. A payment recorded by somebody who holds ONLY
   * this (not `fee.manage`) is ALWAYS held for a second person's approval,
   * whatever its size: "manual payment entry does not immediately become final
   * unless the user possesses explicit posting authority". It cannot record a
   * refund, raise an invoice or approve anything.
   */
  FEE_PAYMENT_RECORD: "fee.payment.record",
  /**
   * Write and PUBLISH fee schedules (stage 2): categories, schedules, items,
   * eligibility rules, submit for approval, publish, generate invoices.
   *
   * The finance office's CONFIGURATION tier — accountant, bursar, principal,
   * school_admin; deliberately not junior_admin, who records fees but does not
   * set what the school charges. Approving a schedule is NOT this permission:
   * it is `fee.approve` (a different person, engine-enforced), because what
   * every family is billed is a money decision like any other. Publishing has
   * no permission of its own on purpose — only an APPROVED schedule can be
   * published, so the control is the approval, not a third key.
   */
  FEE_SCHEDULE_WRITE: "fee.schedule.write",
  /**
   * REQUEST a refund of a payment (stage 7a). The finance office's act —
   * accountant, bursar, principal, school_admin; not the cashier, who takes
   * money and never gives it back, and not junior_admin. A request is only a
   * request: a DIFFERENT `fee.approve` holder decides it (engine-enforced), and
   * nothing moves until it is processed.
   */
  FEE_REFUND_REQUEST: "fee.refund.request",
  /**
   * SEND an approved refund and record how it went (stage 7a): the payout
   * method and the transfer reference that proves it. Not an approval — the
   * decision is already made — but the act that moves the money, so it is its
   * own permission rather than everyone's who can read a refund.
   */
  FEE_REFUND_PROCESS: "fee.refund.process",
  /**
   * READ settlements — what the providers actually paid into the school's
   * bank, and how each settled charge matched the ledger (stage 7c). The
   * finance read tier, the auditor included: reconciliation is evidence.
   */
  FEE_RECONCILE_READ: "fee.reconcile.read",
  /**
   * IMPORT a settlement file and re-run matching (stage 7c). Changes no money:
   * it records what a provider reports and compares it with the ledger. Not the
   * platform-wide `fee.reconcile.run`, which sweeps every school.
   */
  FEE_RECONCILE_MANAGE: "fee.reconcile.manage",
  /**
   * READ the finance reports (plan §12, stage 8d) — school-wide figures and
   * the per-pupil rows behind them, and their exports. Reading only; held by
   * the finance office, the auditor and the board, never a family.
   */
  FEE_REPORT_READ: "fee.report.read",
  /**
   * Whether each pupil in the reader's OWN form class has fees overdue — a
   * yes/no, never an amount or a bill (decision D4, stage 8e). Teachers; the
   * service narrows it to the class's named supervisor.
   */
  FEE_STATUS_READ: "fee.status.read",
} as const;

/**
 * WHO SEES EVERY PUPIL'S BILLING — a ROW SCOPE, never an authority.
 *
 * This set was written TEN times across the finance services, in two meanings
 * and with drift: search left out junior_admin (who records payments), the
 * receipt download left out board and junior_admin, two "tell finance" lists
 * left out the principal, and five inline copies still listed super_admin, who
 * holds no standing scope over a school's data. Two named definitions now; a
 * new finance role is a row here, not a sweep.
 *
 * Holding this scope grants SIGHT. What a holder may DO is still its
 * permissions — an auditor sees every invoice and can change none.
 */
export const FINANCE_READ_ROLES = [
  "accountant",
  "bursar",
  "school_admin",
  "principal",
  "board",
  "junior_admin",
  "cashier",
  "auditor",
] as const;

/**
 * WHO RUNS THE FINANCE OFFICE — told about exceptions (a dispute, an
 * overpayment, a ledger mismatch, a transfer with no invoice), and may act for
 * a family (pay online on their behalf). Narrower than the read scope on
 * purpose: board, junior_admin, cashier and auditor are not paged about money.
 */
export const FINANCE_OFFICE_ROLES = ["accountant", "bursar", "school_admin", "principal"] as const;

export function inFinanceReadScope(roles: readonly string[]): boolean {
  return roles.some((r) => (FINANCE_READ_ROLES as readonly string[]).includes(r));
}
export function inFinanceOffice(roles: readonly string[]): boolean {
  return roles.some((r) => (FINANCE_OFFICE_ROLES as readonly string[]).includes(r));
}

/**
 * The DEFAULT threshold, in the platform's HOME currency: ₦50,000 in kobo.
 *
 * // GOTCHA: this is a naira figure and it was applied to every school on the
 * platform, whatever `school.currency` says. 5,000,000 minor units is:
 *
 *     NGN   ₦50,000        the figure intended
 *     GBP   £50,000        the control is effectively OFF
 *     GHS   GHS 50,000     likewise
 *     XOF   5,000,000 F    a zero-decimal currency: a hundred times too lax
 *
 * A maker-checker rule that never triggers is not a weaker control, it is no
 * control — and it degrades SILENTLY, on a screen that goes on saying large
 * payments need a second signature. There is no FX rate anywhere in this
 * platform and inventing one to convert a control threshold would be worse than
 * the bug, so the school is ASKED (`school.paymentApprovalThresholdMinor`).
 */
export const PAYMENT_APPROVAL_THRESHOLD_MINOR = 5_000_000;

/**
 * The threshold that actually applies to a school.
 *
 * FAIL-SAFE DIRECTION MATTERS, and it is the opposite of the one the library
 * fine uses. This is a CONTROL: an unset control must not stop protecting, so a
 * school billing in a currency the default was never written for requires a
 * second signature on EVERY payment until somebody states the figure. That is
 * loud and fixable in one save; the alternative is a two-person rule that
 * quietly never fires. Golden Rule #7.
 *
 * A school on the platform's own currency keeps the existing default, so
 * nothing changes for anyone already live.
 */
export function effectivePaymentApprovalThresholdMinor(input: {
  configuredMinor: number | null | undefined;
  currency: string | null | undefined;
}): number {
  if (input.configuredMinor != null) return input.configuredMinor;
  const currency = (input.currency || PLATFORM_HOME_CURRENCY).toUpperCase();
  return currency === PLATFORM_HOME_CURRENCY ? PAYMENT_APPROVAL_THRESHOLD_MINOR : 0;
}

/** The currency every hard-coded money constant in this platform is written in. */
/**
 * The currency the PLATFORM itself keeps its books in.
 *
 * Distinct from a school's FEE currency and from what any one school is BILLED
 * in. Headline platform figures are reported in this, with every other market
 * broken out beside them — money is never summed across currencies.
 *
 * It lives here for historical reasons and is the ONE definition:
 * `platform-analytics.service.ts` had grown a private `HOME_CURRENCY` and the
 * attention queue beside it a hard-coded naira sign, which is how two surfaces
 * stating one fact drift apart.
 */
export const PLATFORM_HOME_CURRENCY = "NGN";

/**
 * The overdue library fine per day that applies to a school.
 *
 * Deliberately next to `effectivePaymentApprovalThresholdMinor`, because the
 * pair is only legible together: both resolve a naira constant for a school
 * that may bill in anything, and they fail in OPPOSITE directions.
 *
 *   a CONTROL, unset  ->  tighten (every payment needs a second signature)
 *   a CHARGE,  unset  ->  zero    (no fine at all)
 *
 * An unset control that relaxes stops protecting; an unset charge that guesses
 * bills a family £50 a day for an overdue library book. Golden Rule #7 read
 * properly is "choose the more restrictive option", and which option is more
 * restrictive depends on who the rule is pointed at.
 */
export function effectiveLibraryFinePerDayMinor(input: {
  configuredMinor: number | null | undefined;
  currency: string | null | undefined;
  homeDefaultMinor: number;
}): number {
  if (input.configuredMinor != null) return input.configuredMinor;
  const currency = (input.currency || PLATFORM_HOME_CURRENCY).toUpperCase();
  return currency === PLATFORM_HOME_CURRENCY ? input.homeDefaultMinor : 0;
}

/**
 * The threshold is judged against everything posted on an invoice in this
 * window, not against one payment on its own.
 *
 * Per-payment alone is trivially evaded: two payments of NGN 30,000 post
 * immediately where one of NGN 60,000 waits for a second pair of eyes.
 * Confirmed live before this was added — same amount, same person, same
 * invoice, one route through the control and one straight past it.
 *
 * 24 hours rather than "ever": a family genuinely paying in instalments across
 * a term should not have every later payment held, and the control is about a
 * large sum moving at once.
 */
export const PAYMENT_APPROVAL_WINDOW_HOURS = 24;

/**
 * Does this payment need a second signature?
 *
 * `recentPostedMinor` is what has already POSTED on the same invoice inside the
 * window. Refunds always need one, whatever the amount.
 */
export function paymentNeedsApproval(input: {
  kind: string;
  amountMinor: number;
  recentPostedMinor: number;
  /** REQUIRED, and deliberately so: making it a parameter is what finds every
   *  caller that was relying on a naira default. Same reason `PaystackService`
   *  made `currency` required. */
  thresholdMinor: number;
}): boolean {
  if (input.kind === "REFUND") return true;
  return input.amountMinor + input.recentPostedMinor >= input.thresholdMinor;
}

/** Chargeback-rate escalation: this many disputes opened against one school
 *  within the window escalates an OPERATOR_ALERT to the platform owner (a
 *  climbing dispute rate risks the gateway suspending the merchant account). */
export const DISPUTE_ALERT_THRESHOLD = 3;
export const DISPUTE_ALERT_WINDOW_DAYS = 30;

export type FeesPermission = (typeof FEES_PERMISSIONS)[keyof typeof FEES_PERMISSIONS];

/** Suggested role -> permission additions (spread into the foundation mapping). */
export const FEES_ROLE_PERMISSIONS = {
  accountant: [FEES_PERMISSIONS.FEE_READ, FEES_PERMISSIONS.FEE_MANAGE],
  principal: [FEES_PERMISSIONS.FEE_READ, FEES_PERMISSIONS.FEE_MANAGE],
  school_admin: [FEES_PERMISSIONS.FEE_READ, FEES_PERMISSIONS.FEE_MANAGE],
  board: [FEES_PERMISSIONS.FEE_READ],
  parent: [FEES_PERMISSIONS.FEE_READ],
  student: [FEES_PERMISSIONS.FEE_READ],
} as const;
