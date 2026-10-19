// =============================================================================
// Receipts — issued ONCE, by the writer every posting already goes through
// =============================================================================
// Finance stage 6a. A receipt used to be a number DERIVED at render time
// (`RCP-<date>-<id8>`), so there was nothing to void, re-issue or verify, and
// two renderings disagreed: the PDF took the date from `createdAt`, the journal
// CSV from `paidAt`, so a backdated payment had two "receipt numbers".
//
// WHERE IT IS ISSUED: `allocatePayment` calls this, and `allocatePayment` is the
// one writer every posting path uses (settlement for every rail, record and
// approve, credit, library fines — gated by `every-posted-payment-is-allocated`).
// Hanging the receipt off that writer gives every rail a receipt with no new
// door to forget; a separate call at seven sites would be right six times.
//
// WHAT GETS ONE: kind PAYMENT only — money the payer handed over. A refund,
// applied credit or scholarship award is not.
//
// ONCE: a payment that has EVER had a receipt gets nothing new from here —
// which is the reallocation case (`allocatePayment` runs again for the same
// payment), and also the voided case (6b): a receipt voided WITHOUT a
// replacement must stay without one, not be silently re-issued by the next
// move of the money. A replacement is only ever `reissueReceiptInTx`, from an
// approved RECEIPT_VOID. The partial unique index
// `receipt_one_issued_per_payment` is the backstop for a race past the check.
// =============================================================================
import type { TenantTx } from "../integrity/integrity.foundation";
import { generateVerificationCode } from "../common/verification-code";
import { reserveDocumentNumbers } from "./invoice-number";

export interface IssuedReceipt {
  id: string;
  number: string;
  verificationCode: string;
}

export async function issueReceiptInTx(
  tx: TenantTx,
  payment: { id: string; schoolId: string; kind: string },
  issuedById: string,
): Promise<IssuedReceipt | null> {
  if (payment.kind !== "PAYMENT") return null;
  const existing = await tx.receipt.findMany({
    where: { paymentId: payment.id },
    select: { id: true, number: true, verificationCode: true, status: true },
  });
  if (existing.length > 0) {
    const issued = existing.find((r) => r.status === "ISSUED");
    return issued ? { id: issued.id, number: issued.number, verificationCode: issued.verificationCode } : null;
  }
  return createReceipt(tx, payment, issuedById);
}

/**
 * A REPLACEMENT receipt — a new number and a new code — for a payment whose
 * receipt was just voided by an approved RECEIPT_VOID. The only caller; the
 * caller voids the old one first, in the same transaction, so the partial
 * unique index (one ISSUED per payment) holds throughout.
 */
export function reissueReceiptInTx(
  tx: TenantTx,
  payment: { id: string; schoolId: string },
  issuedById: string,
): Promise<IssuedReceipt> {
  return createReceipt(tx, payment, issuedById);
}

async function createReceipt(tx: TenantTx, payment: { id: string; schoolId: string }, issuedById: string): Promise<IssuedReceipt> {
  const [number] = await reserveDocumentNumbers(tx, payment.schoolId, "RECEIPT", 1);
  return tx.receipt.create({
    data: {
      schoolId: payment.schoolId,
      paymentId: payment.id,
      number,
      issuedById,
      verificationCode: generateVerificationCode(),
    },
    select: { id: true, number: true, verificationCode: true },
  });
}
