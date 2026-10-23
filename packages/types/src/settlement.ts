// =============================================================================
// Settlements (finance stage 7c) — the pure rules, written once
// =============================================================================
// A SETTLEMENT is what a provider actually paid into the school's bank: a date,
// a currency, and the charges it covers, each with the provider's fee. Matching
// asks, of every charge the provider says it settled: is it one we recorded,
// for the amount we charged? The answers are the raw material of
// reconciliation; deciding what to do about a difference is stage 7d.
//
// The CSV here is OUR template, not any provider's export format: a school (or
// its bank) re-shapes the report into these columns. Claiming to read a
// provider's own export, whose headers nobody here has seen, would be a promise
// the parser cannot keep.
// =============================================================================

import { currencyDecimals } from "./currency";
import { parseCsvRows } from "./dto/student-import-template";

export const SETTLEMENT_PROVIDERS = ["PAYSTACK", "STRIPE", "MPESA", "MTN_MOMO", "AIRTEL_MONEY", "BANK"] as const;
export type SettlementProvider = (typeof SETTLEMENT_PROVIDERS)[number];

/**
 * What one settled charge turned out to be.
 *   MATCHED          a payment we posted, for exactly what we charged.
 *   AMOUNT_MISMATCH  a payment we posted, for a DIFFERENT amount — the gap is
 *                    `expectedMinor - amountMinor`, and somebody must look.
 *   NOT_POSTED       a payment we hold, but awaiting approval or rejected —
 *                    the provider says the money arrived.
 *   CURRENCY_MISMATCH the reference is ours, the currency is not — never
 *                    compared as numbers (there is no FX rate).
 *   OTHER            not a bill payment but ours: a credit purchase or an
 *                    admission form fee.
 *   DUPLICATE        settled already, in another settlement line.
 *   UNMATCHED        nothing of ours carries the reference.
 */
export const SETTLEMENT_MATCH_STATUSES = [
  "MATCHED",
  "AMOUNT_MISMATCH",
  "NOT_POSTED",
  "CURRENCY_MISMATCH",
  "OTHER",
  "DUPLICATE",
  "UNMATCHED",
] as const;
export type SettlementMatchStatus = (typeof SETTLEMENT_MATCH_STATUSES)[number];

/** The statuses that need a person: everything but a clean match or ours-but-not-a-bill. */
export const SETTLEMENT_EXCEPTION_STATUSES = ["AMOUNT_MISMATCH", "NOT_POSTED", "CURRENCY_MISMATCH", "DUPLICATE", "UNMATCHED"] as const satisfies readonly SettlementMatchStatus[];

export interface SettlementLineFacts {
  currency: string;
  amountMinor: number;
  /** The payment the reference names in this school, if any. */
  payment: {
    status: string;
    kind: string;
    currency: string;
    amountMinor: number;
    /** What the gateway was asked to charge (payment_attempt.chargedMinor) —
     *  the invoice amount plus any fee the payer bore. Null for a rail with no
     *  attempt (a bank transfer, a manual entry): then the payment's amount. */
    chargedMinor: number | null;
  } | null;
  /** The reference is a credit purchase or an admission form fee of this school. */
  otherOfOurs: boolean;
  /** Another settlement line already holds this reference. */
  alreadySettled: boolean;
}

export interface SettlementMatch {
  status: SettlementMatchStatus;
  /** What we expected the provider to have settled, when we know. */
  expectedMinor: number | null;
}

/** The ONE matching rule — the import, the re-match and the sweep all call it. */
export function matchSettlementLine(f: SettlementLineFacts): SettlementMatch {
  if (f.alreadySettled) return { status: "DUPLICATE", expectedMinor: null };
  if (!f.payment) return { status: f.otherOfOurs ? "OTHER" : "UNMATCHED", expectedMinor: null };
  const p = f.payment;
  if (p.currency !== f.currency) return { status: "CURRENCY_MISMATCH", expectedMinor: null };
  const expected = p.chargedMinor ?? p.amountMinor;
  if (p.status !== "POSTED" || p.kind !== "PAYMENT") return { status: "NOT_POSTED", expectedMinor: expected };
  return { status: f.amountMinor === expected ? "MATCHED" : "AMOUNT_MISMATCH", expectedMinor: expected };
}

// --- The CSV template ---------------------------------------------------------

/** The template's columns, in order. Amounts are MAJOR units, as a bank report
 *  prints them; the currency says how many decimals it may carry. */
export const SETTLEMENT_CSV_COLUMNS = ["settlement_id", "settled_on", "currency", "reference", "amount", "fee"] as const;

export const SETTLEMENT_CSV_TEMPLATE =
  `${SETTLEMENT_CSV_COLUMNS.join(",")}\n` +
  "STL-2026-0042,2026-10-15,NGN,PSK-7f3a9c,15000.00,225.00\n" +
  "STL-2026-0042,2026-10-15,NGN,PSK-b81d04,4500.00,67.50\n";

/** At most this many lines in one file. */
export const SETTLEMENT_CSV_MAX_ROWS = 20_000;

export interface ParsedSettlementLine {
  reference: string;
  amountMinor: number;
  feeMinor: number;
}
export interface ParsedSettlement {
  providerSettlementId: string;
  settledOn: string;
  currency: string;
  lines: ParsedSettlementLine[];
}
export interface SettlementCsvResult {
  settlements: ParsedSettlement[];
  /** Every row that could not be read, with its line number and why. A file
   *  with any errors is imported NOT AT ALL — a settlement half-read is a total
   *  that is wrong in a way nobody can see. */
  errors: Array<{ line: number; message: string }>;
}

/** A money cell in MAJOR units, read EXACTLY: never more decimals than the
 *  currency has, never a rounding that changes the figure. */
/** One charge's ceiling — the int4 a settlement LINE is stored in. A day's
 *  TOTAL is bigint; a single charge past NGN 21.4m is a file error. */
export const SETTLEMENT_LINE_MAX_MINOR = 2_147_483_647;

export function majorCellToMinor(cell: string, currency: string): number | null {
  const t = cell.trim().replace(/,/g, "");
  const m = /^(\d+)(?:\.(\d+))?$/.exec(t);
  if (!m) return null;
  const dp = currencyDecimals(currency);
  const frac = m[2] ?? "";
  if (frac.length > dp) return null;
  const minor = Number(m[1]) * 10 ** dp + Number((frac + "0".repeat(dp)).slice(0, dp) || "0");
  return Number.isSafeInteger(minor) ? minor : null;
}

function isRealDay(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** Read a settlement CSV in the template. Pure: the browser can preview with it,
 *  and the API reads the same file with the same rule. */
export function parseSettlementCsv(text: string): SettlementCsvResult {
  const errors: SettlementCsvResult["errors"] = [];
  const rows = parseCsvRows(text);
  if (rows.length === 0) return { settlements: [], errors: [{ line: 1, message: "The file is empty." }] };
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const missing = SETTLEMENT_CSV_COLUMNS.filter((c) => !header.includes(c));
  if (missing.length) return { settlements: [], errors: [{ line: 1, message: `Missing column(s): ${missing.join(", ")}. Use the template.` }] };
  const at = (c: (typeof SETTLEMENT_CSV_COLUMNS)[number]) => header.indexOf(c);
  const body = rows.slice(1).map((cells, i) => ({ cells, line: i + 2 })).filter((r) => r.cells.some((c) => c.trim() !== ""));
  if (body.length > SETTLEMENT_CSV_MAX_ROWS) {
    return { settlements: [], errors: [{ line: 1, message: `At most ${SETTLEMENT_CSV_MAX_ROWS} lines per file; this has ${body.length}. Split it.` }] };
  }
  const byId = new Map<string, ParsedSettlement>();
  const seen = new Set<string>();
  for (const { cells, line } of body) {
    const get = (c: (typeof SETTLEMENT_CSV_COLUMNS)[number]) => (cells[at(c)] ?? "").trim();
    const id = get("settlement_id");
    const day = get("settled_on");
    const currency = get("currency").toUpperCase();
    const reference = get("reference");
    if (!id) { errors.push({ line, message: "No settlement_id." }); continue; }
    if (!isRealDay(day)) { errors.push({ line, message: `settled_on "${day}" is not a real YYYY-MM-DD day.` }); continue; }
    if (!/^[A-Z]{3}$/.test(currency)) { errors.push({ line, message: `currency "${get("currency")}" is not a three-letter code.` }); continue; }
    if (!reference) { errors.push({ line, message: "No reference." }); continue; }
    const amount = majorCellToMinor(get("amount"), currency);
    const fee = majorCellToMinor(get("fee") || "0", currency);
    if (amount === null || amount <= 0) { errors.push({ line, message: `amount "${get("amount")}" is not a positive ${currency} figure with at most ${currencyDecimals(currency)} decimals.` }); continue; }
    if (amount > SETTLEMENT_LINE_MAX_MINOR) { errors.push({ line, message: `amount "${get("amount")}" is larger than one charge can be — check the column is the charge, not a total.` }); continue; }
    if (fee === null || fee > amount) { errors.push({ line, message: `fee "${get("fee")}" is not a ${currency} figure no larger than the amount.` }); continue; }
    if (seen.has(`${id}|${reference}`)) { errors.push({ line, message: `${reference} appears twice in settlement ${id}.` }); continue; }
    seen.add(`${id}|${reference}`);
    const s = byId.get(id);
    if (s && (s.settledOn !== day || s.currency !== currency)) {
      errors.push({ line, message: `Settlement ${id} is given two different days or currencies — one settlement is one day and one currency.` });
      continue;
    }
    if (!s) byId.set(id, { providerSettlementId: id, settledOn: day, currency, lines: [] });
    byId.get(id)!.lines.push({ reference, amountMinor: amount, feeMinor: fee });
  }
  return { settlements: [...byId.values()], errors };
}
