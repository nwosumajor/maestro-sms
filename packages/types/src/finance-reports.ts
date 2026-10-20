// =============================================================================
// The finance reports (plan §12, stage 8d) — the catalogue, written once
// =============================================================================
// Every report is the SAME shape, so one screen and one export serve them all:
// a period (or "as at now"), rows, a TOTAL per currency computed in the
// database over the whole filter (never summed off the page on screen), and a
// CSV that runs the same query as the screen. Money is never added across
// currencies: every money column sits beside the row's own currency.
// =============================================================================

export type FinanceReportColumnKind = "text" | "date" | "money" | "count";

export interface FinanceReportColumn {
  key: string;
  label: string;
  kind: FinanceReportColumnKind;
}

export interface FinanceReportDef {
  key: string;
  title: string;
  description: string;
  /** "period": rows dated within from–to. "asAt": the position now; no period. */
  window: "period" | "asAt";
  /** What a row is dated BY, said on the screen and in the file. */
  datedBy: string | null;
  columns: FinanceReportColumn[];
  /** The money/count columns totalled per currency. */
  totals: string[];
  /** Said on the screen and in the file — what the figures mean and do not. */
  notes: string[];
}

const money = (key: string, label: string): FinanceReportColumn => ({ key, label, kind: "money" });
const count = (key: string, label: string): FinanceReportColumn => ({ key, label, kind: "count" });
const text = (key: string, label: string): FinanceReportColumn => ({ key, label, kind: "text" });
const date = (key: string, label: string): FinanceReportColumn => ({ key, label, kind: "date" });

export const FINANCE_REPORTS = [
  {
    key: "invoice-register",
    title: "Invoice register",
    description: "Every bill issued in the period, with what was paid on it and what is still owed.",
    window: "period",
    datedBy: "the day the bill was issued",
    columns: [date("issuedOn", "Issued"), text("reference", "Bill"), text("pupil", "Pupil"), text("className", "Class"), date("dueOn", "Due"), text("status", "Status"), text("currency", "Currency"), money("totalMinor", "Billed"), money("paidMinor", "Paid"), money("outstandingMinor", "Outstanding")],
    totals: ["totalMinor", "paidMinor", "outstandingMinor"],
    notes: ["Paid is what reached the bill (its allocations), as of now. A cancelled bill owes nothing."],
  },
  {
    key: "outstanding-by-class",
    title: "Outstanding by class",
    description: "What each class's pupils owe on open bills, and how much of it is overdue.",
    window: "asAt",
    datedBy: null,
    columns: [text("className", "Class"), text("currency", "Currency"), count("pupils", "Pupils owing"), count("bills", "Open bills"), money("outstandingMinor", "Outstanding"), money("overdueMinor", "Overdue")],
    totals: ["pupils", "bills", "outstandingMinor", "overdueMinor"],
    notes: ["A pupil is counted under their current class (the first by name if in several); one with no class is under \"No class\".", "Overdue: past the due day, by the school's calendar."],
  },
  {
    key: "payment-methods",
    title: "Payment methods",
    description: "Money received and returned in the period, by how it came in.",
    window: "period",
    datedBy: "the day the money was paid",
    columns: [text("method", "Method"), text("currency", "Currency"), count("payments", "Payments"), money("receivedMinor", "Received"), count("refunds", "Refunds"), money("refundedMinor", "Refunded"), money("netMinor", "Net")],
    totals: ["payments", "receivedMinor", "refunds", "refundedMinor", "netMinor"],
    notes: ["Posted money only — payments awaiting approval are not received yet."],
  },
  {
    key: "discounts-waivers",
    title: "Discounts & waivers",
    description: "Standing discounts applied to bills issued in the period, and credit notes approved in it.",
    window: "period",
    datedBy: "the bill's issue day (discounts) or the approval day (credit notes)",
    columns: [text("source", "Kind"), text("type", "Type"), text("currency", "Currency"), count("lines", "Times given"), money("amountMinor", "Amount")],
    totals: ["lines", "amountMinor"],
    notes: ["Amounts are what was taken off bills, shown as positive figures."],
  },
  {
    key: "credit-balances",
    title: "Credit balances",
    description: "Every pupil holding credit with the school, and how much.",
    window: "asAt",
    datedBy: null,
    columns: [text("pupil", "Pupil"), text("className", "Class"), text("currency", "Currency"), money("balanceMinor", "Credit held")],
    totals: ["balanceMinor"],
    notes: ["Credit is money the school holds for a pupil and has not applied to a bill."],
  },
  {
    key: "refunds",
    title: "Refunds",
    description: "Refunds asked for in the period, and how each one went.",
    window: "period",
    datedBy: "the day the refund was asked for",
    columns: [date("requestedOn", "Asked"), text("number", "Refund"), text("pupil", "Pupil"), text("status", "Status"), text("payoutMethod", "Paid out by"), date("processedOn", "Sent"), text("currency", "Currency"), money("amountMinor", "Amount")],
    totals: ["amountMinor"],
    notes: ["The total is every refund asked for, whatever became of it — the status says which went."],
  },
  {
    key: "reconciliation-exceptions",
    title: "Reconciliation exceptions",
    description: "Every reconciliation case opened in the period — what was wrong, who has it, and how it ended.",
    window: "period",
    datedBy: "the day the case was opened",
    columns: [date("openedOn", "Opened"), text("number", "Case"), text("type", "Kind"), text("status", "Status"), text("reference", "Reference"), text("owner", "Owner"), date("closedOn", "Closed"), text("currency", "Currency"), money("differenceMinor", "At issue")],
    totals: ["differenceMinor"],
    notes: ["\"At issue\" is the money needing explanation when the case opened — fixed, never negative."],
  },
  {
    key: "fee-category-performance",
    title: "Fee-category performance",
    description: "Per fee category, what bills issued in the period charged, took off, and collected.",
    window: "period",
    datedBy: "the day the bill was issued",
    columns: [text("category", "Category"), text("currency", "Currency"), money("billedMinor", "Billed"), money("discountMinor", "Discounted"), money("netMinor", "Net billed"), money("collectedMinor", "Collected"), money("outstandingMinor", "Outstanding")],
    totals: ["billedMinor", "discountMinor", "netMinor", "collectedMinor", "outstandingMinor"],
    notes: [
      "Collected is SHARED OUT across a bill's categories in proportion to each one's net share of the bill — a payment pays a bill, not a line.",
      "Lines not raised from a fee schedule are under \"Not from a schedule\".",
    ],
  },
] as const satisfies readonly FinanceReportDef[];

export type FinanceReportKey = (typeof FINANCE_REPORTS)[number]["key"];

export function financeReport(key: string): FinanceReportDef | undefined {
  return (FINANCE_REPORTS as readonly FinanceReportDef[]).find((r) => r.key === key);
}

/** One CSV export carries at most this many rows; a larger period is refused
 *  with the count, never cut short. */
export const FINANCE_REPORT_EXPORT_MAX = 100_000;
