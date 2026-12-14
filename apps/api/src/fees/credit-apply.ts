// =============================================================================
// SPENDING A PUPIL'S CREDIT ON THEIR BILLS — one function, every door.
// =============================================================================
// Credit (a prepayment, a moved overpayment, a paid bill cancelled into
// credit, a scholarship landing with nothing to pay) used to reach a bill ONLY
// when somebody in the finance office opened that bill and pressed "Apply
// credit". The help page, the manual and the "Prepayment received" email all
// told families it would be applied to future invoices — and nothing did. So
// a family that paid ahead was issued next term's bill at full balance and
// then CHASED by the reminder sweep for money they had already handed over.
//
// Now credit never sits while the same pupil has an open bill it can pay:
//   - when a bill is ISSUED, the pupil's credit is applied to it
//     (`applyCreditToInvoiceInTx`), and
//   - when credit ARRIVES, it is applied to the pupil's open bills, oldest
//     due first (`applyCreditToOpenBillsInTx`).
// The "Apply credit" button is the same function, so the rules cannot differ:
//   - never more than the bill still owes, counting money AWAITING approval
//     as committed (the overpayment guard's rule);
//   - only credit in the BILL's currency — there is no FX rate here;
//   - serialised per pupil and currency by an advisory lock (the ledger is
//     append-only, so there is no balance row to lock), and the bill itself
//     row-locked like every other writer of an invoice's money;
//   - recorded as an APPLIED credit entry + a POSTED CREDIT payment +
//     its allocation, audited `fee.credit.apply` (with `auto` and `trigger`).
// =============================================================================

import { resolveRegion } from "@sms/types";
import type { AuditLogService, TenantTx } from "../integrity/integrity.foundation";
import { allocatePayment, invoiceStatusForNet, netPaidMinor } from "./net-paid";
import { lockInvoices, pendingByInvoice } from "./open-invoices";

/** A credit entry with no currency predates multi-currency credit: it is in the school's own. */
export function creditEntryCurrency(entryCurrency: string | null, schoolCurrency: string): string {
  return entryCurrency ?? schoolCurrency;
}

/** The credit rows in `currency` — including legacy currency-less rows when that is the school's own. */
export function creditCurrencyWhere(currency: string, schoolCurrency: string): { currency: string } | { OR: Array<{ currency: string | null }> } {
  return currency === schoolCurrency ? { OR: [{ currency }, { currency: null }] } : { currency };
}

/** The school's own currency, read in the caller's transaction. */
export async function schoolCurrencyInTx(tx: TenantTx, schoolId: string): Promise<string> {
  const school = await tx.school.findFirst({ where: { id: schoolId }, select: { country: true, currency: true } });
  return resolveRegion(school ?? {}).currency;
}

export type CreditTrigger = "MANUAL" | "INVOICE_ISSUED" | "CREDIT_ADDED";

export interface CreditApplyResult {
  appliedMinor: number;
  /** Why nothing was applied, when nothing was. */
  none?: "NOT_OPEN" | "NOTHING_OWED" | "NO_CREDIT" | "CREDIT_IN_ANOTHER_CURRENCY";
  invoice: { id: string; reference: string; studentId: string; currency: string; totalMinor: number } | null;
  /** What the bill still owes after this (posted money only). */
  balanceAfterMinor: number;
  /** Credit left in the bill's currency after this. */
  creditLeftMinor: number;
}

interface Ctx {
  schoolId: string;
  actorId: string;
  audit: AuditLogService;
  trigger: CreditTrigger;
  /** Resolved once by a caller doing many; read here otherwise. */
  schoolCurrency?: string;
}

/** Apply the pupil's credit to ONE bill, inside the caller's transaction. Never throws for "nothing to apply". */
export async function applyCreditToInvoiceInTx(tx: TenantTx, ctx: Ctx, invoiceId: string): Promise<CreditApplyResult> {
  await lockInvoices(tx, [invoiceId]);
  const inv = await tx.invoice.findFirst({
    where: { id: invoiceId },
    select: { id: true, studentId: true, totalMinor: true, status: true, reference: true, currency: true },
  });
  if (!inv) return { appliedMinor: 0, none: "NOT_OPEN", invoice: null, balanceAfterMinor: 0, creditLeftMinor: 0 };
  const invoice = { id: inv.id, reference: inv.reference, studentId: inv.studentId, currency: inv.currency, totalMinor: inv.totalMinor };
  const paid = await netPaidMinor(tx, invoiceId);
  if (inv.status !== "ISSUED" && inv.status !== "PARTIALLY_PAID") {
    return { appliedMinor: 0, none: "NOT_OPEN", invoice, balanceAfterMinor: inv.totalMinor - paid, creditLeftMinor: 0 };
  }
  // Money awaiting a second signature is COMMITTED against the bill: applying
  // credit over it would overpay the bill the moment that payment is approved.
  const pending = Math.max(0, (await pendingByInvoice(tx, [invoiceId])).get(invoiceId) ?? 0);
  const owed = inv.totalMinor - paid - pending;
  const schoolCurrency = ctx.schoolCurrency ?? (await schoolCurrencyInTx(tx, ctx.schoolId));
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`credit:${ctx.schoolId}:${inv.studentId}:${inv.currency}`}))`;
  const agg = await tx.studentCreditEntry.aggregate({
    where: { studentId: inv.studentId, ...creditCurrencyWhere(inv.currency, schoolCurrency) },
    _sum: { deltaMinor: true },
  });
  const credit = agg._sum.deltaMinor ?? 0;
  if (owed <= 0) return { appliedMinor: 0, none: "NOTHING_OWED", invoice, balanceAfterMinor: inv.totalMinor - paid, creditLeftMinor: credit };
  if (credit <= 0) {
    const all = await tx.studentCreditEntry.aggregate({ where: { studentId: inv.studentId }, _sum: { deltaMinor: true } });
    return {
      appliedMinor: 0,
      none: (all._sum.deltaMinor ?? 0) > 0 ? "CREDIT_IN_ANOTHER_CURRENCY" : "NO_CREDIT",
      invoice,
      balanceAfterMinor: inv.totalMinor - paid,
      creditLeftMinor: 0,
    };
  }
  const apply = Math.min(owed, credit);
  await tx.studentCreditEntry.create({
    data: {
      schoolId: ctx.schoolId,
      studentId: inv.studentId,
      deltaMinor: -apply,
      currency: inv.currency,
      reason: "APPLIED",
      reference: invoiceId,
      note: `Applied to invoice ${inv.reference}${ctx.trigger === "MANUAL" ? "" : " automatically"}`,
      createdById: ctx.actorId,
    },
  });
  const payment = await tx.payment.create({
    data: {
      schoolId: ctx.schoolId,
      invoiceId,
      amountMinor: apply,
      method: "OTHER",
      kind: "CREDIT",
      status: "POSTED",
      note: ctx.trigger === "MANUAL" ? "Credit balance applied" : "Credit balance applied automatically",
      recordedById: ctx.actorId,
    },
  });
  await allocatePayment(tx, payment, ctx.actorId);
  const newPaid = paid + apply;
  await tx.invoice.update({ where: { id: invoiceId }, data: { status: invoiceStatusForNet(newPaid, inv.totalMinor) } });
  await ctx.audit.record(
    {
      actorId: ctx.actorId,
      action: "fee.credit.apply",
      entity: "invoice",
      entityId: invoiceId,
      schoolId: ctx.schoolId,
      metadata: { appliedMinor: apply, currency: inv.currency, auto: ctx.trigger !== "MANUAL", trigger: ctx.trigger },
    },
    tx,
  );
  return { appliedMinor: apply, invoice, balanceAfterMinor: inv.totalMinor - newPaid, creditLeftMinor: credit - apply };
}

/** How many of a pupil's open bills one arrival of credit will walk. A pupil
 *  with more open bills than this in one currency is an exception a person
 *  should look at; what is left stays as credit, visibly, on the account. */
export const OPEN_BILLS_PER_PASS = 50;

/** Credit has just ARRIVED for a pupil: spend it on their open bills in that currency, oldest due first. */
export async function applyCreditToOpenBillsInTx(
  tx: TenantTx,
  ctx: Omit<Ctx, "trigger">,
  studentId: string,
  currency: string,
): Promise<CreditApplyResult[]> {
  const open = await tx.invoice.findMany({
    where: { studentId, currency, status: { in: ["ISSUED", "PARTIALLY_PAID"] } },
    orderBy: [{ dueDate: "asc" }, { id: "asc" }],
    select: { id: true },
    take: OPEN_BILLS_PER_PASS,
  });
  const schoolCurrency = ctx.schoolCurrency ?? (await schoolCurrencyInTx(tx, ctx.schoolId));
  const out: CreditApplyResult[] = [];
  for (const { id } of open) {
    const r = await applyCreditToInvoiceInTx(tx, { ...ctx, trigger: "CREDIT_ADDED", schoolCurrency }, id);
    if (r.appliedMinor > 0) out.push(r);
    if (r.creditLeftMinor <= 0 && r.none !== "NOTHING_OWED") break;
  }
  return out;
}

/**
 * Of these pupils, which hold any credit at all — ONE grouped query, so a fee
 * run over 2,000 pupils does the per-bill work only for the few who have some.
 */
export async function pupilsWithCredit(tx: TenantTx, studentIds: string[]): Promise<Set<string>> {
  const ids = [...new Set(studentIds)].filter(Boolean);
  if (ids.length === 0) return new Set();
  const rows = await tx.studentCreditEntry.groupBy({
    by: ["studentId"],
    where: { studentId: { in: ids } },
    _sum: { deltaMinor: true },
  });
  return new Set(
    (rows as Array<{ studentId: string; _sum: { deltaMinor: number | null } }>)
      .filter((r) => (r._sum.deltaMinor ?? 0) > 0)
      .map((r) => r.studentId),
  );
}
