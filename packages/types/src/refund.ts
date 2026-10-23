// =============================================================================
// Refunds (finance stage 7a) — the pure rules, written once
// =============================================================================
// What may still be refunded is decided HERE and nowhere else: by the request
// (under the invoice and payment locks), by the approval's re-check, by the
// payout's re-check, and by the screen that offers the amount. Four readers of
// one rule; a fifth spelling is how two of them come to disagree.
// =============================================================================

export const REFUND_STATUSES = ["REQUESTED", "APPROVED", "PROCESSING", "PROCESSED", "FAILED", "REJECTED", "CANCELLED"] as const;
export type RefundStatus = (typeof REFUND_STATUSES)[number];

/** The RESERVATION: a request in any of these holds its amount against the
 *  payment and the invoice. FAILED holds too — the money has not gone, and the
 *  office will either send it again or cancel, which is what releases it. */
export const OPEN_REFUND_STATUSES = ["REQUESTED", "APPROVED", "PROCESSING", "FAILED"] as const satisfies readonly RefundStatus[];

export const REFUND_DESTINATIONS = ["MANUAL", "ORIGINAL_METHOD"] as const;
export type RefundDestination = (typeof REFUND_DESTINATIONS)[number];

/** How a MANUAL payout left the school. Never CARD — a card refund goes back
 *  through the provider that took it (ORIGINAL_METHOD), never by hand. */
export const REFUND_PAYOUT_METHODS = ["CASH", "BANK_TRANSFER", "MOBILE_MONEY", "OTHER"] as const;
export type RefundPayoutMethod = (typeof REFUND_PAYOUT_METHODS)[number];

export interface RefundableInput {
  /** This payment's money on this invoice now — the net of its allocations
   *  there. Money it moved to credit or to another bill is not here. */
  paymentOnInvoiceMinor: number;
  /** The invoice's net paid (POSTED allocations, every payment). */
  invoicePaidMinor: number;
  /** Σ of the invoice's lines marked non-refundable (positive amounts only). */
  nonRefundableLinesMinor: number;
  /** Refunds of THIS payment on this invoice — open AND processed. A processed
   *  refund is booked under the refund's own payment, so `paymentOnInvoiceMinor`
   *  never falls when one goes; leaving processed ones out reset this bound. */
  openForPaymentMinor: number;
  /** Open refund requests of ANY payment on this invoice (includes the above),
   *  plus refunds of the invoice still awaiting approval from before stage 7. */
  openForInvoiceMinor: number;
}

export type RefundLimit = "PAYMENT" | "INVOICE" | "NON_REFUNDABLE";

export interface Refundable {
  refundableMinor: number;
  /** Which bound decided it, so a refusal can say why rather than only how much. */
  limitedBy: RefundLimit;
  /** Of the invoice's money, how much counts as having paid for non-refundable lines. */
  nonRefundableConsumedMinor: number;
}

/**
 * §7.4 of the plan: refundable = what this payment put on this invoice, less
 * its open requests — and never more than the invoice itself can give back:
 * its paid money, less what paid for NON-REFUNDABLE lines, less every open
 * request on it.
 *
 * Non-refundable lines are taken to be paid FIRST. Allocations are per invoice,
 * not per line, so which charge a payment covered is not recorded anywhere;
 * assuming the non-refundable ones were covered first is the reading that can
 * never refund a charge the school said it keeps (Golden Rule #7 — the more
 * restrictive option), and the refusal says so rather than doing it silently.
 */
export function refundableAmount(x: RefundableInput): Refundable {
  const nonRefundableConsumedMinor = Math.max(0, Math.min(x.invoicePaidMinor, x.nonRefundableLinesMinor));
  const byPayment = x.paymentOnInvoiceMinor - x.openForPaymentMinor;
  const byInvoiceBeforeLines = x.invoicePaidMinor - x.openForInvoiceMinor;
  const byInvoice = byInvoiceBeforeLines - nonRefundableConsumedMinor;
  let limitedBy: RefundLimit = "PAYMENT";
  let amount = byPayment;
  if (byInvoice < amount) {
    amount = byInvoice;
    limitedBy = byInvoiceBeforeLines < byPayment ? "INVOICE" : "NON_REFUNDABLE";
  }
  return { refundableMinor: Math.max(0, amount), limitedBy, nonRefundableConsumedMinor };
}

/** A sentence for a refusal, from the bound that decided it. */
export function refundLimitReason(limit: RefundLimit): string {
  switch (limit) {
    case "PAYMENT":
      return "that is what this payment still has on the invoice, less what has already been refunded or requested from it";
    case "INVOICE":
      return "that is what the invoice still holds, less refunds of it already requested";
    case "NON_REFUNDABLE":
      return "the invoice's non-refundable charges are counted as paid first, and those are not refunded";
  }
}

/**
 * Where a manual refund goes, as typed — with every run of five or more digits
 * cut to its last four. A refund names an account so the office can check it
 * went to the right family; it does not need to hold the account number, and a
 * refund row is read by more people than a bank file is.
 */
export function maskDestination(text: string | null | undefined): string | null {
  const t = (text ?? "").trim().replace(/\s+/g, " ");
  if (!t) return null;
  return t
    .replace(/\d[\d -]{3,}\d/g, (run) => {
      const digits = run.replace(/\D/g, "");
      return digits.length >= 5 ? `****${digits.slice(-4)}` : run;
    })
    .slice(0, 200);
}
