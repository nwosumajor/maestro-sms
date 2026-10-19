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
// ONCE: a payment already holding an ISSUED receipt gets nothing new — which is
// exactly the reallocation case, where `allocatePayment` runs again for the
// same payment. The partial unique index `receipt_one_issued_per_payment` is
// the backstop if two transactions ever race past the check.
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
  const existing = await tx.receipt.findFirst({
    where: { paymentId: payment.id, status: "ISSUED" },
    select: { id: true, number: true, verificationCode: true },
  });
  if (existing) return existing;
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
