// =============================================================================
// Where one payment's money goes — the pure rule (finance stage 5b)
// =============================================================================
// Plan §7.3. ONE function decides how a payment is spread over a pupil's open
// invoices — used by the recording form's preview, by the service that posts
// it, and by an approval that posts it later — so the three cannot disagree.
//
//   1. Invoices the payer CHOSE, in the order chosen. Each must be one of the
//      open invoices offered; an id that is not is a problem, never skipped.
//   2. Otherwise, oldest DUE first, then the older invoice, then id — a TOTAL
//      order, so the same inputs always split the same way.
//   3. Each invoice takes at most what it still owes. Whatever is left is
//      EXCESS — it becomes the pupil's credit, never income and never an
//      invisible overpayment.
// Integer minor units throughout.
// =============================================================================

export interface OpenInvoiceLike {
  id: string;
  dueDate: Date | string;
  createdAt?: Date | string;
  /** Still owed (total − paid); ≤ 0 takes nothing. */
  outstandingMinor: number;
}

export interface AllocationPlan {
  lines: Array<{ invoiceId: string; amountMinor: number }>;
  /** Money with nowhere to go — the pupil's credit. */
  excessMinor: number;
  /** Why the plan cannot be used as given (empty = it can). */
  problems: string[];
}

const at = (v: Date | string | undefined) => (v === undefined ? 0 : new Date(v).getTime());

export function oldestDueFirst<T extends OpenInvoiceLike>(invoices: readonly T[]): T[] {
  return [...invoices].sort(
    (a, b) => at(a.dueDate) - at(b.dueDate) || at(a.createdAt) - at(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

export function planAllocation(
  invoices: readonly OpenInvoiceLike[],
  amountMinor: number,
  selection?: readonly string[] | null,
): AllocationPlan {
  const problems: string[] = [];
  if (!Number.isInteger(amountMinor) || amountMinor <= 0) problems.push("The amount must be above zero.");
  let order: OpenInvoiceLike[];
  if (selection && selection.length > 0) {
    const byId = new Map(invoices.map((i) => [i.id, i]));
    const seen = new Set<string>();
    order = [];
    for (const id of selection) {
      if (seen.has(id)) {
        problems.push("An invoice is chosen twice.");
        continue;
      }
      seen.add(id);
      const inv = byId.get(id);
      if (!inv) problems.push("A chosen invoice is not one of this pupil's open invoices in this currency.");
      else order.push(inv);
    }
  } else {
    order = oldestDueFirst(invoices);
  }
  let left = Math.max(0, Math.floor(amountMinor));
  const lines: AllocationPlan["lines"] = [];
  for (const inv of order) {
    if (left <= 0) break;
    const take = Math.min(left, Math.max(0, inv.outstandingMinor));
    if (take <= 0) continue;
    lines.push({ invoiceId: inv.id, amountMinor: take });
    left -= take;
  }
  return { lines, excessMinor: left, problems };
}
