// =============================================================================
// Standing discounts — the pure rules (finance stage 3)
// =============================================================================
// Plan: docs/plans/INVOICE-PAYMENT-EXTENSION.md §5.3, §7.1.
//
// A STANDING discount belongs to a pupil for a period (a session, or one term
// of it) and is applied to every bill a fee schedule GENERATES for them in that
// period — a sibling discount is agreed once, not re-typed on every invoice.
// It is maker-checker: requested by finance staff, approved by a DIFFERENT fee
// approver through the workflow engine, and only then applied.
//
// ONE function prices it (`discountsForBill`), used by the schedule preview,
// the approver's summary and the generation that writes the bills — the same
// reason `chargesForPupil` is one function.
//
// Money is integer minor units; a percentage is BASIS POINTS (10,000 = 100%).
// There is no float anywhere in this file.
// =============================================================================

export const STUDENT_DISCOUNT_TYPES = ["FIXED", "PERCENT", "SIBLING", "SCHOLARSHIP", "STAFF_CHILD", "WAIVER"] as const;
export type StudentDiscountTypeValue = (typeof STUDENT_DISCOUNT_TYPES)[number];

/** What the bill line says. Deliberately NOT the reason — a reason may say
 *  "hardship" or name a sponsor, and the bill is read by the whole family. */
export const STUDENT_DISCOUNT_LABELS: Record<StudentDiscountTypeValue, string> = {
  FIXED: "Discount",
  PERCENT: "Discount",
  SIBLING: "Sibling discount",
  SCHOLARSHIP: "Scholarship",
  STAFF_CHILD: "Staff-child discount",
  WAIVER: "Fee waiver",
};

/** How each type is priced: an amount, a percentage, either, or the whole line. */
export const STUDENT_DISCOUNT_PRICING: Record<StudentDiscountTypeValue, "AMOUNT" | "PERCENT" | "EITHER" | "FULL"> = {
  FIXED: "AMOUNT",
  PERCENT: "PERCENT",
  SIBLING: "EITHER",
  SCHOLARSHIP: "EITHER",
  STAFF_CHILD: "EITHER",
  WAIVER: "FULL",
};

export const STUDENT_DISCOUNT_STATUSES = ["PENDING_APPROVAL", "ACTIVE", "REJECTED", "WITHDRAWN", "ENDED"] as const;
export type StudentDiscountStatusValue = (typeof STUDENT_DISCOUNT_STATUSES)[number];

export const STUDENT_DISCOUNT_STATUS_LABELS: Record<StudentDiscountStatusValue, string> = {
  PENDING_APPROVAL: "Awaiting approval",
  ACTIVE: "Active",
  REJECTED: "Rejected",
  WITHDRAWN: "Withdrawn before a decision",
  ENDED: "Ended",
};

export const BASIS_POINTS_WHOLE = 10_000;

export interface DiscountTermsInput {
  discountType: StudentDiscountTypeValue;
  amountMinor?: number | null;
  percentBp?: number | null;
  maxAmountMinor?: number | null;
}

/**
 * Why a discount as written cannot be requested (empty = it can). Shape only —
 * whether the pupil really has a sibling here is the service's question.
 */
export function studentDiscountProblems(d: DiscountTermsInput & { reason?: string | null }): string[] {
  const out: string[] = [];
  const pricing = STUDENT_DISCOUNT_PRICING[d.discountType];
  const hasAmount = d.amountMinor != null;
  const hasPercent = d.percentBp != null;
  if (pricing === "FULL") {
    if (hasAmount || hasPercent) out.push("A waiver is the whole charge — give no amount or percentage.");
  } else if (pricing === "AMOUNT" && (!hasAmount || hasPercent)) {
    out.push("A fixed discount needs an amount (and no percentage).");
  } else if (pricing === "PERCENT" && (!hasPercent || hasAmount)) {
    out.push("A percentage discount needs a percentage (and no amount).");
  } else if (pricing === "EITHER" && hasAmount === hasPercent) {
    out.push("Give EITHER an amount off each bill OR a percentage — not both, not neither.");
  }
  if (hasAmount && (!Number.isInteger(d.amountMinor) || (d.amountMinor as number) <= 0)) out.push("The amount must be above zero.");
  if (hasPercent && (!Number.isInteger(d.percentBp) || (d.percentBp as number) <= 0 || (d.percentBp as number) > BASIS_POINTS_WHOLE)) {
    out.push("The percentage must be above 0% and at most 100%.");
  }
  if (d.maxAmountMinor != null) {
    if (!hasPercent) out.push("A cap only applies to a percentage discount.");
    else if (!Number.isInteger(d.maxAmountMinor) || d.maxAmountMinor <= 0) out.push("The cap must be above zero.");
  }
  if (d.reason !== undefined && (d.reason ?? "").trim().length < 3) out.push("Say why — the approver decides on the reason.");
  return out;
}

/** One line of a bill being priced. */
export interface BillLineLike {
  /** Stable id of the line within this bill (the schedule item id). */
  id: string;
  categoryId: string | null;
  amountMinor: number;
  /** Lower settles first; also the order a FIXED discount is spread in. */
  allocationPriority?: number | null;
}

/** A standing discount, as the pricing function needs it. */
export interface StandingDiscountLike extends DiscountTermsInput {
  id: string;
  /** Null = every line on the bill. */
  categoryId: string | null;
}

export interface AppliedDiscount {
  discountId: string;
  /** What was actually taken off this bill — may be less than the discount's
   *  face value when the lines it reaches are smaller. Zero = it reached
   *  nothing on this bill (wrong category), and the caller reports it. */
  amountMinor: number;
}

/**
 * Price a bill's standing discounts — the ONE rule.
 *
 *   - Discounts are applied in the order given (the caller passes them oldest
 *     approved first), each against what is LEFT of the lines it reaches, so
 *     stacked discounts can never take a line below zero.
 *   - PERCENT is `floor(line × bp / 10,000)` per line, on the line's ORIGINAL
 *     amount, then capped at what is left. The remainder of a rounding stays
 *     with the bill — rounding never silently favours the school OR the family,
 *     it simply never manufactures a minor unit.
 *   - A percentage's `maxAmountMinor` caps the discount across the whole bill.
 *   - FIXED is an amount off EACH bill, spread across the lines it reaches in
 *     allocation-priority order (then line order), capped at each line.
 *   - WAIVER takes every line it reaches to zero.
 *
 * Returns one entry per discount, in input order, and the bill's net total.
 */
export function discountsForBill(
  lines: readonly BillLineLike[],
  discounts: readonly StandingDiscountLike[],
): { applied: AppliedDiscount[]; grossMinor: number; discountMinor: number; netMinor: number } {
  const order = lines
    .map((l, i) => ({ l, i }))
    .sort((a, b) => (a.l.allocationPriority ?? 100) - (b.l.allocationPriority ?? 100) || a.i - b.i);
  const left = new Map(lines.map((l) => [l.id, Math.max(0, l.amountMinor)]));
  const applied: AppliedDiscount[] = [];
  for (const d of discounts) {
    const reach = order.filter(({ l }) => d.categoryId == null || l.categoryId === d.categoryId);
    let taken = 0;
    const pricing = STUDENT_DISCOUNT_PRICING[d.discountType];
    const usePercent = pricing === "PERCENT" || (pricing === "EITHER" && d.percentBp != null);
    if (pricing === "FULL") {
      for (const { l } of reach) {
        taken += left.get(l.id)!;
        left.set(l.id, 0);
      }
    } else if (usePercent) {
      const bp = d.percentBp ?? 0;
      let cap = d.maxAmountMinor ?? Number.POSITIVE_INFINITY;
      for (const { l } of reach) {
        const want = Math.floor((Math.max(0, l.amountMinor) * bp) / BASIS_POINTS_WHOLE);
        const take = Math.min(want, left.get(l.id)!, cap);
        left.set(l.id, left.get(l.id)! - take);
        taken += take;
        cap -= take;
        if (cap <= 0) break;
      }
    } else {
      let remaining = d.amountMinor ?? 0;
      for (const { l } of reach) {
        if (remaining <= 0) break;
        const take = Math.min(remaining, left.get(l.id)!);
        left.set(l.id, left.get(l.id)! - take);
        remaining -= take;
        taken += take;
      }
    }
    applied.push({ discountId: d.id, amountMinor: taken });
  }
  const grossMinor = lines.reduce((n, l) => n + Math.max(0, l.amountMinor), 0);
  const discountMinor = applied.reduce((n, a) => n + a.amountMinor, 0);
  return { applied, grossMinor, discountMinor, netMinor: grossMinor - discountMinor };
}

/** Does a discount for (session, term?) cover a bill for (session, term?)?
 *  A discount with no term covers every bill of its session; one for a term
 *  covers only that term's bills (a session-wide bill is not "that term"). */
export function discountCoversPeriod(
  discount: { sessionId: string; termId: string | null },
  bill: { sessionId: string; termId: string | null },
): boolean {
  if (discount.sessionId !== bill.sessionId) return false;
  return discount.termId == null || discount.termId === bill.termId;
}

/** "10% off (at most ₦5,000)", "₦20,000 off each bill", "the whole charge" —
 *  for screens and approval summaries. `fmt` formats minor units. */
export function describeDiscountTerms(d: DiscountTermsInput, fmt: (minor: number) => string): string {
  const pricing = STUDENT_DISCOUNT_PRICING[d.discountType];
  if (pricing === "FULL") return "the whole charge";
  if (d.percentBp != null) {
    const pct = (d.percentBp / 100).toFixed(d.percentBp % 100 === 0 ? 0 : 2);
    return d.maxAmountMinor != null ? `${pct}% off (at most ${fmt(d.maxAmountMinor)} a bill)` : `${pct}% off`;
  }
  return `${fmt(d.amountMinor ?? 0)} off each bill`;
}
