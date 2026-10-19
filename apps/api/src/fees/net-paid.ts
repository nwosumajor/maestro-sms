// =============================================================================
// What an invoice has actually been paid
// =============================================================================
// ONE definition of "paid", because there were fifteen hand-written copies of it
// and three places that used a Prisma aggregate which cannot express it at all.
//
// The rule, as `FeesService.paidMinor` has always stated it: **POSTED payments
// minus POSTED refunds. PENDING_APPROVAL and REJECTED rows never count toward
// the balance.**
//
// `_sum: { amountMinor: true }` cannot subtract a REFUND, so the aggregate sites
// approximated it two different ways and BOTH understate what a family owes:
//
//   where: { status: POSTED, kind: PAYMENT }   refunds EXCLUDED
//       -> outstanding short by the refund
//   where: { status: POSTED }                  refunds added as POSITIVE
//       -> outstanding short by TWICE the refund
//
// On an invoice of 500 paid 300 and refunded 100, the school is owed 300. The
// first shape says 200; the second says 100. The card rail, which does the
// reduce properly, says 300 — verified live against the same invoice.
//
// A balance that is too LOW is the dangerous direction: it is the number a
// payment rail asks a parent for, and the number a leaver's transcript decision
// is taken on.
// =============================================================================

import { Prisma } from "@sms/db";
import type { TenantTx } from "../integrity/integrity.foundation";
import { issueReceiptInTx } from "./receipt";

// =============================================================================
// FROM STAGE 5 ON, "PAID" IS THE SUM OF AN INVOICE'S ALLOCATIONS.
// =============================================================================
// A payment is money RECEIVED; an allocation is that money APPLIED to an
// invoice (`payment_allocation`, signed: refunds and reversals negative). The
// per-invoice figure is therefore a plain SUM — no refund sign to remember, no
// status to filter (only a POSTED payment has allocations; a deferred trigger
// guarantees it) — and it stays right when one payment settles several
// invoices or is moved by reversal, which a sum over payments cannot express.
//
// What still reads PAYMENTS, deliberately: money RECEIVED — collections by
// date, cash in a till, funds held by the platform, the journal. That is a
// question about the payment, and a payment split across three invoices was
// still one receipt of money.
// =============================================================================

type PaymentRow = { amountMinor: number; kind: string };

/** Net of a set of already-loaded PAYMENT rows (money received, signed).
 *  For what an INVOICE has been paid, use `netPaidMinor` / `netPaidByInvoice`. */
export function netPaidOf(rows: readonly PaymentRow[]): number {
  return rows.reduce((n, p) => n + (p.kind === "REFUND" ? -p.amountMinor : p.amountMinor), 0);
}

/** Net paid on ONE invoice: the signed sum of its allocations. */
export async function netPaidMinor(tx: TenantTx, invoiceId: string): Promise<number> {
  const r = await tx.paymentAllocation.aggregate({ where: { invoiceId }, _sum: { amountMinor: true } });
  return r._sum.amountMinor ?? 0;
}

/**
 * Net paid per invoice for a whole set of invoices — the batched form, for the
 * screens that price many pupils at once. `where` filters allocations by the
 * invoice they land on (`{ invoiceId: { in: ids } }`, `{ invoice: { … } }`).
 * One grouped query: the sign is already in the rows.
 */
export async function netPaidByInvoice(
  tx: TenantTx,
  where: Prisma.PaymentAllocationWhereInput,
): Promise<Map<string, number>> {
  const rows = await tx.paymentAllocation.groupBy({ by: ["invoiceId"], where, _sum: { amountMinor: true } });
  return new Map(rows.map((r) => [r.invoiceId, r._sum.amountMinor ?? 0]));
}

/**
 * The ONE raw-SQL definition of "net paid per invoice", for the reports that
 * aggregate in the database. Use as a CTE body:
 *
 *   WITH paid AS (${netPaidByInvoiceSql()}) SELECT … LEFT JOIN paid …
 *
 * Columns: "invoiceId", paid (bigint, signed minor units). RLS confines it to
 * the tenant; `invoiceFilter` narrows it further — a condition on
 * `a."invoiceId"`, e.g. Prisma.sql`a."invoiceId" IN (SELECT id FROM billable)`.
 * It was copied into five reports as a signed sum over POSTED PAYMENTS — right
 * only while every payment named exactly one invoice.
 */
export function netPaidByInvoiceSql(invoiceFilter?: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`SELECT a."invoiceId", SUM(a."amountMinor") AS paid FROM "payment_allocation" a ${
    invoiceFilter ? Prisma.sql`WHERE ${invoiceFilter}` : Prisma.empty
  } GROUP BY a."invoiceId"`;
}

/**
 * Apply a POSTED payment's money — the ONE writer of allocations.
 *
 * Every path that makes a payment POSTED calls this in the SAME transaction;
 * the deferred trigger refuses the commit otherwise. `lines` default to the
 * whole payment against the invoice it names, signed as every balance has
 * always treated it (a REFUND subtracts) — which is every payment until
 * stage 5b allocates across invoices.
 */
export async function allocatePayment(
  tx: TenantTx,
  payment: { id: string; schoolId: string; invoiceId: string; amountMinor: number; kind: string },
  allocatedById: string,
  opts: { lines?: Array<{ invoiceId: string; amountMinor: number; reversesId?: string }>; reason?: string } = {},
): Promise<void> {
  const signed = payment.kind === "REFUND" ? -payment.amountMinor : payment.amountMinor;
  const lines = (opts.lines ?? [{ invoiceId: payment.invoiceId, amountMinor: signed }]).filter((l) => l.amountMinor !== 0);
  if (lines.length === 0) return;
  await tx.paymentAllocation.createMany({
    data: lines.map((l) => ({
      schoolId: payment.schoolId,
      paymentId: payment.id,
      invoiceId: l.invoiceId,
      amountMinor: l.amountMinor,
      reversesId: l.reversesId ?? null,
      allocatedById,
      reason: opts.reason ?? null,
    })),
  });
  // Money RECEIVED gets its receipt here, in the posting transaction — once
  // (see receipt.ts: a reallocation re-enters this writer and issues nothing).
  await issueReceiptInTx(tx, payment, allocatedById);
}

/**
 * The status an invoice's money says it should carry — the ONE rule.
 *
 * Seven writers decided this, spelled five ways: four the full rule, two with
 * no ISSUED branch (sound only because they ran after money was added), and the
 * library keeping the old status rather than issuing a DRAFT. Each was right
 * where it stood; a rule written seven times is the shape that goes wrong on
 * the eighth. `ledger-integrity` checks stored statuses against this same rule
 * in SQL, and `one-rule-for-paid.spec` fails on a new spelling of it.
 *
 * `whenUnpaid` is the status for nothing paid. ISSUED for a bill that has been
 * issued; the library passes the invoice's CURRENT status so a fine landing on
 * a DRAFT does not issue it as a side effect.
 */
export function invoiceStatusForNet(netPaidMinor: number, totalMinor: number): "PAID" | "PARTIALLY_PAID" | "ISSUED";
export function invoiceStatusForNet<U extends string>(
  netPaidMinor: number,
  totalMinor: number,
  whenUnpaid: U,
): "PAID" | "PARTIALLY_PAID" | U;
export function invoiceStatusForNet(netPaidMinor: number, totalMinor: number, whenUnpaid: string = "ISSUED"): string {
  if (netPaidMinor >= totalMinor) return "PAID";
  if (netPaidMinor > 0) return "PARTIALLY_PAID";
  return whenUnpaid;
}
