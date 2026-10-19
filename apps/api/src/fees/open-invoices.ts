// =============================================================================
// A pupil's open invoices, and what each can still take (finance stage 5b)
// =============================================================================
// ONE definition of "what a new payment can still go to", shared by the
// recording form's data, the posting of a payment across invoices, its approval,
// and the targets offered for moving money — so none of them can disagree:
//
//   outstanding = total − paid (its allocations) − money awaiting approval
//
// Pending money counts against the bill for the reason the one-invoice guard
// learned the hard way: two payments each for the full balance both passed when
// neither could see the other. A pending REFUND does not free anything up — it
// has not happened yet — so only a positive pending figure is subtracted.
//
// Bounded by a pupil's OPEN bills, which is what a school chases — not by how
// long the pupil has been here: a paid or cancelled invoice is never read.
// =============================================================================

import { Prisma } from "@sms/db";
import type { TenantTx } from "../integrity/integrity.foundation";
import { netPaidByInvoice } from "./net-paid";

export const OPEN_INVOICE_STATUSES = ["ISSUED", "PARTIALLY_PAID"] as const;

export interface OpenInvoiceRow {
  id: string;
  reference: string;
  status: string;
  currency: string;
  dueDate: Date;
  createdAt: Date;
  totalMinor: number;
  paidMinor: number;
  pendingMinor: number;
  outstandingMinor: number;
}

/** Signed money awaiting approval per invoice (a pending refund is negative). */
export async function pendingByInvoice(tx: TenantTx, invoiceIds: string[]): Promise<Map<string, number>> {
  if (invoiceIds.length === 0) return new Map();
  const rows = await tx.payment.groupBy({
    by: ["invoiceId", "kind"],
    where: { invoiceId: { in: invoiceIds }, status: "PENDING_APPROVAL" },
    _sum: { amountMinor: true },
  });
  const out = new Map<string, number>();
  for (const r of rows) {
    const v = (r._sum.amountMinor ?? 0) * (r.kind === "REFUND" ? -1 : 1);
    out.set(r.invoiceId, (out.get(r.invoiceId) ?? 0) + v);
  }
  return out;
}

/** The pupil's open invoices (one currency, or all), oldest due first. */
export async function openInvoicesOf(tx: TenantTx, studentId: string, currency?: string): Promise<OpenInvoiceRow[]> {
  const invoices = await tx.invoice.findMany({
    where: { studentId, status: { in: [...OPEN_INVOICE_STATUSES] }, ...(currency ? { currency } : {}) },
    select: { id: true, reference: true, status: true, currency: true, dueDate: true, createdAt: true, totalMinor: true },
    orderBy: [{ dueDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });
  const ids = invoices.map((i) => i.id);
  const [paid, pending] = await Promise.all([
    ids.length ? netPaidByInvoice(tx, { invoiceId: { in: ids } }) : Promise.resolve(new Map<string, number>()),
    pendingByInvoice(tx, ids),
  ]);
  return invoices.map((i) => {
    const paidMinor = paid.get(i.id) ?? 0;
    const pendingMinor = pending.get(i.id) ?? 0;
    return { ...i, paidMinor, pendingMinor, outstandingMinor: Math.max(0, i.totalMinor - paidMinor - Math.max(0, pendingMinor)) };
  });
}

/**
 * Row-lock a set of invoices for the rest of the transaction, in ID order — the
 * one order every multi-invoice writer takes them in, so two of them cannot
 * each hold one lock and wait for the other's.
 */
export async function lockInvoices(tx: TenantTx, invoiceIds: string[]): Promise<void> {
  const ids = [...new Set(invoiceIds)].sort();
  if (ids.length === 0) return;
  await tx.$executeRaw`SELECT id FROM "invoice" WHERE id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))}) ORDER BY id FOR UPDATE`;
}

/** Lock the pupil's open invoices in one currency (plus any `also`), id order. */
export async function lockOpenInvoicesOf(tx: TenantTx, studentId: string, currency: string, also: string[] = []): Promise<void> {
  const open = await tx.invoice.findMany({
    where: { studentId, currency, status: { in: [...OPEN_INVOICE_STATUSES] } },
    select: { id: true },
  });
  await lockInvoices(tx, [...open.map((o) => o.id), ...also]);
}
