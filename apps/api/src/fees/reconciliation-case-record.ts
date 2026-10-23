// =============================================================================
// Opening and closing reconciliation cases — the ONE writer (finance stage 7d)
// =============================================================================
// Cases are opened by whatever records a settlement (the file import, the daily
// pull) and by a re-match, and closed by the ledger catching up — all through
// here, in the caller's tenant transaction, so "which lines have a case" has one
// answer. A person's own decisions (assign, resolve, write off) are in
// ReconciliationCaseService.
//
// ONE LIVE CASE PER LINE is a partial UNIQUE index, not a lookup. The two
// callers can never hand over a line that has one — the import's lines were
// created a moment ago, and a re-match opens only for lines whose live case it
// has just closed — so no opener reads the case table first. It did, and
// straight after a large import (stale statistics) each lookup was a scan of
// every case: 5 s for 15,000 lines, on every import and every re-match. A
// violation of the index (only a concurrent writer could cause one) aborts the
// transaction rather than opening a second case.
// =============================================================================

import {
  SETTLEMENT_EXCEPTION_STATUSES,
  formatMoney,
  reconCaseFigures,
  reconCaseReason,
  type ReconCaseType,
  type ReconSystemResolution,
} from "@sms/types";
import type { TenantTx } from "../integrity/integrity.foundation";
import { reserveDocumentNumbers } from "./invoice-number";

const CHUNK = 1_000;
const OPEN = ["OPEN", "ASSIGNED"];
const EXCEPTIONS: readonly string[] = SETTLEMENT_EXCEPTION_STATUSES;

export function isExceptionStatus(status: string): boolean {
  return EXCEPTIONS.includes(status);
}

export type CaseLine = {
  id: string;
  matchStatus: string;
  providerReference: string;
  currency: string;
  amountMinor: number;
  expectedMinor: number | null;
  matchedPaymentId: string | null;
};

/** Open a case for each EXCEPTION line — lines that cannot already have a live
 *  case (see above). Returns how many. */
export async function openLineCasesInTx(tx: TenantTx, schoolId: string, lines: CaseLine[], openedById: string | null): Promise<number> {
  const todo = lines.filter((l) => isExceptionStatus(l.matchStatus));
  if (todo.length === 0) return 0;
  const numbers = await reserveDocumentNumbers(tx, schoolId, "RECON_CASE", todo.length);
  // Stamped here, not by the column default: ageing compares it with a bound
  // UTC instant, and a DEFAULT is the database session's wall clock.
  const createdAt = new Date();
  const data = todo.map((l, i) => {
    const type = l.matchStatus as ReconCaseType;
    const f = reconCaseFigures(type, l.amountMinor, l.expectedMinor);
    return {
      schoolId,
      number: numbers[i],
      type,
      settlementTransactionId: l.id,
      paymentId: l.matchedPaymentId,
      reference: l.providerReference,
      currency: l.currency,
      expectedMinor: f.expectedMinor,
      actualMinor: f.actualMinor,
      differenceMinor: f.differenceMinor,
      reason: reconCaseReason(type, {
        reference: l.providerReference,
        settled: formatMoney(l.amountMinor, l.currency),
        expected: l.expectedMinor === null ? null : formatMoney(l.expectedMinor, l.currency),
      }),
      openedById,
      createdAt,
    };
  });
  for (let i = 0; i < data.length; i += CHUNK) await tx.reconciliationCase.createMany({ data: data.slice(i, i + CHUNK) });
  return data.length;
}

/**
 * Close, by the system, the live cases on these settled lines — the line is
 * matched now, or has a new problem a new case will name. `actorId` is who
 * caused it (the person who re-matched, or the SYSTEM actor for the daily pull).
 * A case whose write-off is still awaiting approval is closed too: its approver
 * is then told there is nothing left to write off.
 */
export async function closeLineCasesInTx(
  tx: TenantTx,
  lineIds: string[],
  resolution: ReconSystemResolution,
  actorId: string,
  note: string,
): Promise<number> {
  let n = 0;
  for (let i = 0; i < lineIds.length; i += CHUNK) {
    const r = await tx.reconciliationCase.updateMany({
      where: { settlementTransactionId: { in: lineIds.slice(i, i + CHUNK) }, status: { in: OPEN } },
      data: { status: "RESOLVED", resolution, resolutionNote: note, resolvedById: actorId, resolvedAt: new Date() },
    });
    n += r.count;
  }
  return n;
}

/**
 * A settlement now covers these payments: their "not yet settled" cases close —
 * when the PROVIDER said so (`source: "API"`, the daily pull). When a FILE
 * somebody imported says so (`"CSV"`), nothing closes: one person's file closing
 * the cases about money that never arrived is how a forged line would hide it.
 * Those cases are returned, still open, for a second fee approver to confirm
 * (`ReconciliationCaseService.requestSettlementConfirmation`). `source` is
 * REQUIRED: a default would have chosen for every caller.
 */
export async function closeUnsettledCasesInTx(
  tx: TenantTx,
  paymentIds: string[],
  actorId: string,
  note: string,
  source: "API" | "CSV",
): Promise<{ closed: number; awaitingConfirmation: string[] }> {
  const ids = [...new Set(paymentIds)];
  if (source === "CSV") {
    const awaiting: string[] = [];
    for (let i = 0; i < ids.length; i += CHUNK) {
      const rows = await tx.reconciliationCase.findMany({
        where: { type: "UNSETTLED", paymentId: { in: ids.slice(i, i + CHUNK) }, status: { in: OPEN }, writeOffRequestId: null },
        select: { id: true },
      });
      awaiting.push(...rows.map((r) => r.id));
    }
    return { closed: 0, awaitingConfirmation: awaiting };
  }
  let n = 0;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const r = await tx.reconciliationCase.updateMany({
      where: { type: "UNSETTLED", paymentId: { in: ids.slice(i, i + CHUNK) }, status: { in: OPEN } },
      data: { status: "RESOLVED", resolution: "MATCHED", resolutionNote: note, resolvedById: actorId, resolvedAt: new Date() },
    });
    n += r.count;
  }
  return { closed: n, awaitingConfirmation: [] };
}
