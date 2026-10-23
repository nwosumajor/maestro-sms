// =============================================================================
// A LOST chargeback, taken off the bills (finance stage 7b)
// =============================================================================
// When a payer's bank wins a dispute, the gateway takes the money back out of
// the school's settlement. Until now the ledger went on saying the school held
// it: finance was told to "record a refund against the invoice" — the door
// stage 7a closed, and a refund REQUEST would be wrong anyway (the money has
// already gone; nobody is sending it). So the outcome is posted here, in the
// transaction that records it:
//
//   - a POSTED REFUND, referenced `CB-<dispute id>`, allocated NEGATIVELY off
//     the bills the disputed payment paid — each bounded by what that payment
//     really still has on the bill (its allocations there, never more than the
//     bill holds), the bill it named first, then the rest by reference;
//   - whatever the bills cannot take (the money was refunded already, or moved
//     to credit) is NOT invented: it is returned as `unplacedMinor`, audited,
//     and told to finance, who decide what it means;
//   - each touched bill's status follows the money — a PAID bill the bank
//     reversed is owed again, which is what happened;
//   - a payment reversed in FULL has its receipt voided;
//   - open refund requests of the payment that have not gone are cancelled —
//     the bank has returned the money already.
//
// ONCE per dispute: the dispute row carries `reversalPaymentId` (unique), and a
// trigger refuses changing the outcome after it.
// =============================================================================

import type { TenantTx } from "../integrity/integrity.foundation";
import { allocatePayment, invoiceStatusForNet, netPaidByInvoice, netPaidMinor } from "./net-paid";
import { lockInvoices } from "./open-invoices";

export interface ChargebackReversal {
  reversalPaymentId: string | null;
  reversedMinor: number;
  unplacedMinor: number;
  lines: Array<{ invoiceId: string; reference: string; amountMinor: number }>;
  receiptVoided: string | null;
  refundsCancelled: string[];
}

export async function reverseChargebackInTx(
  tx: TenantTx,
  args: {
    dispute: { id: string; gatewayDisputeId: string; amountMinor: number; currency: string };
    paymentId: string;
    actorId: string;
  },
): Promise<ChargebackReversal> {
  const pay = await tx.payment.findFirst({
    where: { id: args.paymentId },
    select: { id: true, schoolId: true, invoiceId: true, amountMinor: true, method: true, kind: true, status: true, invoice: { select: { currency: true } } },
  });
  const none: ChargebackReversal = { reversalPaymentId: null, reversedMinor: 0, unplacedMinor: args.dispute.amountMinor, lines: [], receiptVoided: null, refundsCancelled: [] };
  // Only money RECEIVED and POSTED can be clawed back off a bill; and never
  // across currencies — there is no FX rate in this platform.
  if (!pay || pay.kind !== "PAYMENT" || pay.status !== "POSTED" || pay.invoice.currency !== args.dispute.currency) return none;

  const mine = await tx.paymentAllocation.groupBy({ by: ["invoiceId"], where: { paymentId: pay.id }, _sum: { amountMinor: true } });
  const ids = mine.map((m) => m.invoiceId);
  await lockInvoices(tx, [...ids, pay.invoiceId]);
  await tx.$executeRaw`SELECT id FROM "payment" WHERE id = ${pay.id}::uuid FOR UPDATE`;

  const paid = await netPaidByInvoice(tx, { invoiceId: { in: ids } });
  const invoices = await tx.invoice.findMany({ where: { id: { in: ids } }, select: { id: true, reference: true, totalMinor: true, status: true } });
  const refOf = new Map(invoices.map((i) => [i.id, i.reference]));
  const onBill = mine
    .map((m) => ({ invoiceId: m.invoiceId, minor: Math.max(0, Math.min(m._sum.amountMinor ?? 0, paid.get(m.invoiceId) ?? 0)) }))
    .filter((x) => x.minor > 0)
    // The bill the payment named first, then the rest by reference: an order
    // a person can follow on the statement.
    .sort((a, b) => (a.invoiceId === pay.invoiceId ? -1 : b.invoiceId === pay.invoiceId ? 1 : (refOf.get(a.invoiceId) ?? "").localeCompare(refOf.get(b.invoiceId) ?? "")));

  let remaining = Math.min(args.dispute.amountMinor, pay.amountMinor);
  const lines: ChargebackReversal["lines"] = [];
  for (const b of onBill) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, b.minor);
    lines.push({ invoiceId: b.invoiceId, reference: refOf.get(b.invoiceId) ?? "", amountMinor: take });
    remaining -= take;
  }
  const reversed = lines.reduce((n, l) => n + l.amountMinor, 0);
  const unplaced = args.dispute.amountMinor - reversed;
  if (reversed === 0) return { ...none, unplacedMinor: unplaced };

  const reversal = await tx.payment.create({
    data: {
      schoolId: pay.schoolId,
      invoiceId: lines[0].invoiceId,
      amountMinor: reversed,
      method: pay.method,
      kind: "REFUND",
      status: "POSTED",
      // The dispute's own id: unique per dispute, so it can never collide with
      // the stage-4 key, and it is what the gateway dashboard shows.
      reference: `CB-${args.dispute.gatewayDisputeId}`.slice(0, 120),
      note: `Chargeback lost — the payer's bank took this money back (dispute ${args.dispute.gatewayDisputeId}).`,
      paidAt: new Date(),
      recordedById: args.actorId,
      // Settled by the card network, not keyed at a desk.
      manual: false,
    },
  });
  await allocatePayment(tx, reversal, args.actorId, {
    lines: lines.map((l) => ({ invoiceId: l.invoiceId, amountMinor: -l.amountMinor })),
    reason: `chargeback ${args.dispute.gatewayDisputeId}`,
  });
  for (const inv of invoices) {
    if (!lines.some((l) => l.invoiceId === inv.id) || inv.status === "CANCELLED" || inv.status === "DRAFT") continue;
    await tx.invoice.update({ where: { id: inv.id }, data: { status: invoiceStatusForNet(await netPaidMinor(tx, inv.id), inv.totalMinor) } });
  }

  let receiptVoided: string | null = null;
  if (reversed >= pay.amountMinor) {
    const receipt = await tx.receipt.findFirst({ where: { paymentId: pay.id, status: "ISSUED" }, select: { id: true, number: true } });
    if (receipt) {
      await tx.receipt.update({
        where: { id: receipt.id },
        data: { status: "VOID", voidedAt: new Date(), voidReason: `Charged back — the payer's bank took the money back (dispute ${args.dispute.gatewayDisputeId}).`, voidedById: args.actorId },
      });
      receiptVoided = receipt.number;
    }
  }

  // The bank has returned the money: a refund of it that has not gone must not.
  // A request still awaiting a decision is refused at approval (RefundService
  // asks whether the payment was charged back); one already with the card
  // provider cannot be recalled and is reported to finance instead.
  const open = await tx.refundRequest.findMany({ where: { paymentId: pay.id, status: { in: ["APPROVED", "FAILED"] } }, select: { id: true, number: true } });
  for (const r of open) {
    await tx.refundRequest.update({
      where: { id: r.id },
      data: { status: "CANCELLED", cancelledById: args.actorId, cancelledAt: new Date(), cancelReason: `The payer's bank took the money back in a chargeback (dispute ${args.dispute.gatewayDisputeId}).` },
    });
  }

  await tx.paymentDispute.update({
    where: { id: args.dispute.id },
    data: { reversalPaymentId: reversal.id, reversedMinor: reversed, reversedAt: new Date() },
  });
  return { reversalPaymentId: reversal.id, reversedMinor: reversed, unplacedMinor: unplaced, lines, receiptVoided, refundsCancelled: open.map((r) => r.number) };
}

/** Was this payment's money taken back by a lost chargeback? */
export async function wasChargedBack(tx: TenantTx, paymentId: string): Promise<boolean> {
  return (await tx.paymentDispute.count({ where: { paymentId, reversalPaymentId: { not: null } } })) > 0;
}
