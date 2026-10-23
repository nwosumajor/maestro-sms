// =============================================================================
// Reconciliation cases (finance stage 7d) — the pure rules, written once
// =============================================================================
// A settlement says what the provider PAID; matching says, line by line,
// whether our ledger explains it (stage 7c). A line the ledger does not explain
// — and a card payment no settlement has covered — becomes a CASE: numbered,
// owned by somebody, aged, and closed only by a person saying what it was (or by
// the ledger catching up), or written off by two people.
//
// The figures a case was opened with are the DISCREPANCY and never change: a
// case that could be edited into agreement proves nothing. What changes is who
// owns it and how it ended.
// =============================================================================

import { SETTLEMENT_EXCEPTION_STATUSES } from "./settlement";

/** What a case is about: every settlement exception, plus a card payment the
 *  provider has not been seen to settle. */
export const RECON_CASE_TYPES = [...SETTLEMENT_EXCEPTION_STATUSES, "UNSETTLED"] as const;
export type ReconCaseType = (typeof RECON_CASE_TYPES)[number];

export const RECON_CASE_STATUSES = ["OPEN", "ASSIGNED", "RESOLVED", "WRITTEN_OFF"] as const;
export type ReconCaseStatus = (typeof RECON_CASE_STATUSES)[number];
/** Still somebody's work. */
export const OPEN_RECON_CASE_STATUSES = ["OPEN", "ASSIGNED"] as const satisfies readonly ReconCaseStatus[];

/** How a PERSON closes a case — they say which. */
export const RECON_RESOLUTIONS = ["EXPLAINED", "LEDGER_CORRECTED", "PROVIDER_CORRECTED"] as const;
export type ReconResolution = (typeof RECON_RESOLUTIONS)[number];
/** How the SYSTEM closes one: the ledger now explains the line, or the line now
 *  has a different problem and a new case says so. Never chosen by a person. */
export const RECON_SYSTEM_RESOLUTIONS = ["MATCHED", "SUPERSEDED"] as const;
export type ReconSystemResolution = (typeof RECON_SYSTEM_RESOLUTIONS)[number];

export const RECON_CASE_TYPE_LABELS: Record<ReconCaseType, string> = {
  AMOUNT_MISMATCH: "Amount differs",
  NOT_POSTED: "Settled, not posted",
  CURRENCY_MISMATCH: "Currency differs",
  DUPLICATE: "Settled twice",
  UNMATCHED: "Not ours",
  UNSETTLED: "Not yet settled",
};

export const RECON_RESOLUTION_LABELS: Record<ReconResolution | ReconSystemResolution | "WRITTEN_OFF", string> = {
  EXPLAINED: "Explained — nothing to correct",
  LEDGER_CORRECTED: "Our records were corrected",
  PROVIDER_CORRECTED: "The provider corrected it",
  MATCHED: "Matched when the ledger caught up",
  SUPERSEDED: "Replaced by a newer case",
  WRITTEN_OFF: "Written off (two fee approvers)",
};

export interface ReconCaseFigures {
  /** What we expected the provider to settle, when we know. */
  expectedMinor: number | null;
  /** What the provider settled (0 for a payment it has not settled). */
  actualMinor: number;
  /** The money needing explanation — never negative, so the dashboard can add
   *  it up; the direction is in the reason. */
  differenceMinor: number;
}

/** The ONE place a case's figures are worked out from what was found. */
export function reconCaseFigures(type: ReconCaseType, actualMinor: number, expectedMinor: number | null): ReconCaseFigures {
  switch (type) {
    case "AMOUNT_MISMATCH":
      return { expectedMinor, actualMinor, differenceMinor: Math.abs((expectedMinor ?? 0) - actualMinor) };
    case "UNSETTLED":
      return { expectedMinor, actualMinor: 0, differenceMinor: Math.max(0, expectedMinor ?? 0) };
    default:
      // Money the provider paid that the ledger does not hold, holds in another
      // currency, or holds already: all of it needs explaining.
      return { expectedMinor, actualMinor, differenceMinor: Math.abs(actualMinor) };
  }
}

/**
 * Is the school SHORT of money on this case — a card payment no settlement has
 * covered, or a charge settled for less than we took? Closing such a case says
 * the missing money is accounted for, which is a write-off under another name:
 * one person could take a payment that never settled and close the trail with a
 * five-character note while the write-off beside it needed two. So a shortfall
 * closes only through a second fee approver; money the provider paid that we do
 * not explain (not ours, twice, another currency) is not missing, and one person
 * may still close it.
 */
export function reconCaseIsShortfall(type: string, expectedMinor: number | null, actualMinor: number): boolean {
  if (type === "UNSETTLED") return (expectedMinor ?? 0) > 0;
  if (type === "AMOUNT_MISMATCH") return expectedMinor !== null && actualMinor < expectedMinor;
  return false;
}

/** What happened, in a sentence — written when the case is opened, and kept. */
export function reconCaseReason(type: ReconCaseType, f: { reference: string; settled: string; expected: string | null }): string {
  switch (type) {
    case "AMOUNT_MISMATCH":
      return `The provider settled ${f.settled} for ${f.reference}; we charged ${f.expected ?? "a different amount"}.`;
    case "NOT_POSTED":
      return `The provider settled ${f.settled} for ${f.reference}, but our payment with that reference is not posted (awaiting approval or rejected).`;
    case "CURRENCY_MISMATCH":
      return `The provider settled ${f.reference} in a different currency from the bill it paid — never compared as numbers.`;
    case "DUPLICATE":
      return `The provider settled ${f.reference} (${f.settled}) again — it was already in an earlier settlement.`;
    case "UNMATCHED":
      return `The provider settled ${f.settled} for ${f.reference}, and nothing of this school's carries that reference.`;
    case "UNSETTLED":
      return `Card payment ${f.reference} (${f.expected ?? f.settled}) has not been seen in any settlement from the provider.`;
  }
}

/** Ageing buckets, in whole days since the case was opened. */
export const RECON_AGEING_BUCKETS = [
  { key: "D0_7", label: "0–7 days", maxDays: 7 },
  { key: "D8_30", label: "8–30 days", maxDays: 30 },
  { key: "D31_90", label: "31–90 days", maxDays: 90 },
  { key: "D90_PLUS", label: "Over 90 days", maxDays: null },
] as const;
export type ReconAgeingBucket = (typeof RECON_AGEING_BUCKETS)[number]["key"];

export function reconAgeingBucket(ageDays: number): ReconAgeingBucket {
  for (const b of RECON_AGEING_BUCKETS) if (b.maxDays === null || ageDays <= b.maxDays) return b.key;
  return "D90_PLUS";
}
