// =============================================================================
// Money promised to a refund that has not gone yet (finance stage 7a, §7.4)
// =============================================================================
// An OPEN refund request — requested, approved, at the card provider, or failed
// and awaiting a resend — is a RESERVATION against the bill it comes off. The
// ledger does not move until the money has gone, so every writer that moves an
// invoice's money ANYWHERE ELSE must subtract what is reserved first. Before this
// was shared, only the refund writers read it: a reallocation, a cancel into
// credit or an overpayment moved to credit could take money a card refund already
// at Paystack was about to post against — and that post is never re-checked,
// because the money has already left. The family kept the refund AND the credit.
//
// The callers hold the invoice lock (invoice first, then payment — the order
// every money writer takes), so a reservation cannot appear between this read
// and their write.
// =============================================================================

import { OPEN_REFUND_STATUSES } from "@sms/types";
import type { TenantTx } from "../integrity/integrity.foundation";

const OPEN = [...OPEN_REFUND_STATUSES] as string[];

/** Reserved per invoice by open refund requests. `paymentId` narrows it to the
 *  refunds of that one payment; `excludeRequestId` leaves the request being
 *  decided or sent out of its own reservation. */
export async function refundReservedByInvoice(
  tx: TenantTx,
  invoiceIds: string[],
  opts: { paymentId?: string; excludeRequestId?: string } = {},
): Promise<Map<string, number>> {
  if (invoiceIds.length === 0) return new Map();
  const rows = await tx.refundRequest.groupBy({
    by: ["invoiceId"],
    where: {
      invoiceId: { in: invoiceIds },
      status: { in: OPEN },
      ...(opts.paymentId ? { paymentId: opts.paymentId } : {}),
      ...(opts.excludeRequestId ? { id: { not: opts.excludeRequestId } } : {}),
    },
    _sum: { amountMinor: true },
  });
  return new Map(rows.map((r) => [r.invoiceId, Number(r._sum.amountMinor ?? 0)]));
}

/** The open refunds on one invoice, by number — for a refusal that names them. */
export async function openRefundNumbers(tx: TenantTx, invoiceId: string): Promise<string[]> {
  const rows = await tx.refundRequest.findMany({
    where: { invoiceId, status: { in: OPEN } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { number: true },
  });
  return rows.map((r) => r.number);
}
