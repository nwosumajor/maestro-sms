// =============================================================================
// Moving money off an invoice into the pupil's credit — the ONE way (stage 5b)
// =============================================================================
// Three paths move money that sits on an invoice into the pupil's credit
// balance: an overpayment moved off by staff, the excess of a payment recorded
// across several invoices, and an invoice CANCELLED while it holds money. Each
// is the same double entry, and it is written once:
//
//   1. a POSTED system REFUND on the invoice for the amount, allocated
//      NEGATIVE — the money leaves this invoice, and the deferred trigger is
//      satisfied (the refund is fully allocated);
//   2. a positive `student_credit_entry` in the INVOICE's currency.
//
// No money leaves the school, so this is not the maker-checker refund path —
// the CALLER decides who may do it (staff for an overpayment, the recorder or
// approver of a payment for its excess, a second fee approver for a cancel).
// Collections stay honest: the system refund cancels the receipt it moves, and
// the credit is counted as received again only when it is APPLIED to a bill.
//
// The caller must already hold the invoice's row lock (`FOR UPDATE`).
// =============================================================================

import type { TenantTx } from "../integrity/integrity.foundation";
import { allocatePayment } from "./net-paid";

/** Why money became credit — the `student_credit_entry.reason` it is filed under. */
export type CreditMoveReason = "OVERPAYMENT" | "INVOICE_CANCELLED";

export async function moveInvoiceMoneyToCredit(
  tx: TenantTx,
  args: {
    schoolId: string;
    invoice: { id: string; studentId: string; currency: string; reference: string };
    amountMinor: number;
    reason: CreditMoveReason;
    /** Who did it: the staff member, or the approver of a decision. */
    actorId: string;
    /** Printed on the system refund and the credit entry. */
    note: string;
  },
): Promise<{ refundPaymentId: string }> {
  if (!Number.isInteger(args.amountMinor) || args.amountMinor <= 0) {
    throw new Error(`moveInvoiceMoneyToCredit: amount must be a positive integer, got ${args.amountMinor}`);
  }
  const moved = await tx.payment.create({
    data: {
      schoolId: args.schoolId,
      invoiceId: args.invoice.id,
      amountMinor: args.amountMinor,
      method: "OTHER",
      kind: "REFUND",
      status: "POSTED",
      note: args.note.slice(0, 500),
      recordedById: args.actorId,
    },
  });
  // A refund's allocation is negative: the money leaves this invoice.
  await allocatePayment(tx, moved, args.actorId, { reason: args.reason === "INVOICE_CANCELLED" ? "invoice cancelled into credit" : "moved to credit" });
  await tx.studentCreditEntry.create({
    data: {
      schoolId: args.schoolId,
      studentId: args.invoice.studentId,
      deltaMinor: args.amountMinor,
      // Money paid against THIS invoice is in THIS invoice's currency — not
      // the school's, which may be a different one.
      currency: args.invoice.currency,
      reason: args.reason,
      reference: args.invoice.id,
      note: args.note.slice(0, 500),
      createdById: args.actorId,
    },
  });
  return { refundPaymentId: moved.id };
}
