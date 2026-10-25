// =============================================================================
// Recording a settlement — the ONE writer (finance stage 7c)
// =============================================================================
// A settlement reaches the ledger through two doors — a file a school imports,
// and the daily pull from the provider — and both write it HERE, in the tenant
// transaction of the school it belongs to, matched by the one rule
// (`matchSettlementLine`). Two writers would be two definitions of a matched
// charge; this is one.
// =============================================================================

import { randomUUID } from "node:crypto";
import { matchSettlementLine } from "@sms/types";
import type { TenantTx } from "../integrity/integrity.foundation";
import { closeUnsettledCasesInTx, openLineCasesInTx } from "./reconciliation-case-record";

const CHUNK = 1_000;

export type SettlementFacts = {
  payments: Map<string, { id: string; status: string; kind: string; currency: string; amountMinor: number; chargedMinor: number | null }>;
  other: Set<string>;
  settled: Set<string>;
};

function chunks<T>(xs: T[], n = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

/** Everything the rule needs, for a set of references, in a few batched reads.
 *  `excludeSettlementId`: lines of this settlement do not count as "settled
 *  elsewhere" (a re-match asks about its own lines). */
export async function settlementFacts(tx: TenantTx, refs: string[], excludeSettlementId?: string): Promise<SettlementFacts> {
  const payments: SettlementFacts["payments"] = new Map();
  const other = new Set<string>();
  const settled = new Set<string>();
  for (const part of chunks([...new Set(refs)])) {
    const [pays, credits, forms, prior] = await Promise.all([
      tx.payment.findMany({
        where: { reference: { in: part } },
        select: { id: true, reference: true, status: true, kind: true, amountMinor: true, invoice: { select: { currency: true } } },
      }),
      tx.studentCreditEntry.findMany({ where: { reference: { in: part } }, select: { reference: true } }),
      tx.admissionApplication.findMany({ where: { formFeeRef: { in: part } }, select: { formFeeRef: true } }),
      tx.settlementTransaction.findMany({
        where: { providerReference: { in: part }, matchStatus: { not: "DUPLICATE" }, ...(excludeSettlementId ? { settlementId: { not: excludeSettlementId } } : {}) },
        select: { providerReference: true },
      }),
    ]);
    const attempts = await tx.paymentAttempt.findMany({
      where: { reference: { in: part } },
      select: { reference: true, chargedMinor: true, purpose: true },
    });
    const charged = new Map(attempts.map((a) => [a.reference, a.chargedMinor]));
    // A checkout for something other than a bill (a prepayment, a form fee, a
    // credit bundle) is OURS without being a bill: OTHER, never "not ours".
    for (const a of attempts) if (a.purpose !== "INVOICE") other.add(a.reference);
    // A reference can name a refund or a reversal too (CB-…, RFD-…); what a
    // provider SETTLED is money received, so prefer the payment received.
    for (const p of pays.sort((a, b) => (a.kind === "PAYMENT" ? -1 : 1) - (b.kind === "PAYMENT" ? -1 : 1))) {
      if (!p.reference || payments.has(p.reference)) continue;
      payments.set(p.reference, {
        id: p.id, status: p.status, kind: p.kind, currency: p.invoice.currency, amountMinor: p.amountMinor,
        chargedMinor: charged.get(p.reference) ?? null,
      });
    }
    for (const c of credits) if (c.reference) other.add(c.reference);
    for (const f of forms) if (f.formFeeRef) other.add(f.formFeeRef);
    for (const s of prior) settled.add(s.providerReference);
  }
  return { payments, other, settled };
}

export function matchLine(f: SettlementFacts, line: { reference: string; currency: string; amountMinor: number }, alreadySettled: boolean) {
  const pay = f.payments.get(line.reference) ?? null;
  const m = matchSettlementLine({
    currency: line.currency,
    amountMinor: line.amountMinor,
    payment: pay,
    otherOfOurs: f.other.has(line.reference),
    alreadySettled,
  });
  return { ...m, paymentId: m.status === "DUPLICATE" || m.status === "UNMATCHED" || m.status === "OTHER" ? null : (pay?.id ?? null) };
}

/**
 * Write ONE settlement and its lines, matched. `seen` carries the references
 * already written in this run, so a charge settled twice within one file or
 * one pull is a DUPLICATE as surely as one settled in an earlier run.
 *
 * And the reconciliation that follows from it (stage 7d), in the same
 * transaction: every exception line opens a case, and a card payment this
 * settlement covers closes its "not yet settled" case. `actorId` is who did it
 * — the importer, or the SYSTEM actor for the daily pull.
 */
export async function recordSettlementInTx(
  tx: TenantTx,
  facts: SettlementFacts,
  seen: Set<string>,
  actorId: string,
  s: {
    schoolId: string;
    importId: string | null;
    provider: string;
    providerSettlementId: string;
    settledOn: string;
    currency: string;
    source: "CSV" | "API";
    providerStatus: string | null;
    reportedTotalMinor: number | null;
    lines: Array<{ reference: string; amountMinor: number; feeMinor: number }>;
  },
): Promise<{ settlementId: string; lines: number; counts: Record<string, number>; casesOpened: number; unsettledClosed: number; unsettledAwaiting: string[] }> {
  const gross = s.lines.reduce((n, l) => n + l.amountMinor, 0);
  const fee = s.lines.reduce((n, l) => n + l.feeMinor, 0);
  const row = await tx.settlement.create({
    data: {
      schoolId: s.schoolId,
      importId: s.importId,
      provider: s.provider,
      providerSettlementId: s.providerSettlementId,
      settledOn: new Date(`${s.settledOn}T00:00:00.000Z`),
      currency: s.currency,
      grossMinor: gross,
      feeMinor: fee,
      netMinor: gross - fee,
      source: s.source,
      providerStatus: s.providerStatus,
      reportedTotalMinor: s.reportedTotalMinor,
      lineCount: s.lines.length,
    },
  });
  const counts: Record<string, number> = {};
  const data = s.lines.map((l) => {
    const m = matchLine(facts, { reference: l.reference, currency: s.currency, amountMinor: l.amountMinor }, facts.settled.has(l.reference) || seen.has(l.reference));
    seen.add(l.reference);
    counts[m.status] = (counts[m.status] ?? 0) + 1;
    return {
      // Named here, not by the database, so the cases below can point at
      // their lines without reading 20,000 rows back.
      id: randomUUID(),
      schoolId: s.schoolId,
      settlementId: row.id,
      providerReference: l.reference,
      currency: s.currency,
      amountMinor: l.amountMinor,
      feeMinor: l.feeMinor,
      netMinor: l.amountMinor - l.feeMinor,
      matchStatus: m.status,
      matchedPaymentId: m.paymentId,
      expectedMinor: m.expectedMinor,
    };
  });
  for (const part of chunks(data)) await tx.settlementTransaction.createMany({ data: part });
  const casesOpened = await openLineCasesInTx(
    tx,
    s.schoolId,
    data.map((l) => ({ id: l.id, matchStatus: l.matchStatus, providerReference: l.providerReference, currency: l.currency, amountMinor: l.amountMinor, expectedMinor: l.expectedMinor, matchedPaymentId: l.matchedPaymentId })),
    null,
  );
  const unsettled = await closeUnsettledCasesInTx(
    tx,
    data.filter((l) => l.matchStatus === "MATCHED" && l.matchedPaymentId).map((l) => l.matchedPaymentId as string),
    actorId,
    `Settled by the provider in ${s.providerSettlementId}.`,
    s.source,
  );
  return { settlementId: row.id, lines: data.length, counts, casesOpened, unsettledClosed: unsettled.closed, unsettledAwaiting: unsettled.awaitingConfirmation };
}
