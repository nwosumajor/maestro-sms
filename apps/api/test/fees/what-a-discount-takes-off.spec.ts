// =============================================================================
// What a standing discount takes off a bill — the pure rules (finance stage 3)
// =============================================================================
// `discountsForBill` is the ONE pricing rule used by the schedule preview, the
// approver's summary and the generation that writes bills. These pin its
// arithmetic (basis points, floor rounding, caps, stacking order) and, over
// random bills, the invariants that make it safe to apply unattended:
//   - no line is ever taken below zero, so a bill is never worth less than nothing;
//   - net = gross − Σ applied, exactly, in integers;
//   - no discount takes more than its face value.
// =============================================================================

import {
  STUDENT_DISCOUNT_TYPES,
  describeDiscountTerms,
  discountCoversPeriod,
  discountsForBill,
  studentDiscountProblems,
  type BillLineLike,
  type StandingDiscountLike,
} from "@sms/types";

const line = (id: string, amountMinor: number, categoryId: string | null = "TUITION", allocationPriority = 100): BillLineLike => ({
  id,
  amountMinor,
  categoryId,
  allocationPriority,
});

describe("discountsForBill", () => {
  it("takes a percentage per line, flooring each — never inventing a minor unit", () => {
    // 33.33% of 100 + 33.33% of 101: floor(33.33) + floor(33.66) = 33 + 33
    const r = discountsForBill([line("a", 100), line("b", 101)], [{ id: "d", discountType: "PERCENT", percentBp: 3333, categoryId: null }]);
    expect(r.applied).toEqual([{ discountId: "d", amountMinor: 66 }]);
    expect(r.netMinor).toBe(135);
  });

  it("caps a percentage across the whole bill", () => {
    const r = discountsForBill(
      [line("a", 100_000), line("b", 100_000)],
      [{ id: "d", discountType: "SIBLING", percentBp: 1000, maxAmountMinor: 15_000, categoryId: null }],
    );
    expect(r.applied[0].amountMinor).toBe(15_000);
  });

  it("spreads a fixed amount over the lines it reaches in settle-first order, capped per line", () => {
    const r = discountsForBill(
      [line("late", 30_000, "TUITION", 200), line("first", 10_000, "TUITION", 10)],
      [{ id: "d", discountType: "FIXED", amountMinor: 25_000, categoryId: null }],
    );
    expect(r.applied[0].amountMinor).toBe(25_000);
    expect(r.netMinor).toBe(15_000);
  });

  it("a fixed amount larger than the bill takes the bill to zero, not below", () => {
    const r = discountsForBill([line("a", 10_000)], [{ id: "d", discountType: "FIXED", amountMinor: 50_000, categoryId: null }]);
    expect(r.applied[0].amountMinor).toBe(10_000);
    expect(r.netMinor).toBe(0);
  });

  it("reaches only its category — and reports zero when the bill has none of it", () => {
    const lines = [line("t", 50_000, "TUITION"), line("b", 20_000, "BOARDING")];
    const r = discountsForBill(lines, [
      { id: "board", discountType: "WAIVER", categoryId: "BOARDING" },
      { id: "bus", discountType: "WAIVER", categoryId: "TRANSPORT" },
    ]);
    expect(r.applied).toEqual([
      { discountId: "board", amountMinor: 20_000 },
      { discountId: "bus", amountMinor: 0 },
    ]);
    expect(r.netMinor).toBe(50_000);
  });

  it("stacks in the order given, each against what is LEFT", () => {
    const r = discountsForBill(
      [line("a", 10_000)],
      [
        { id: "first", discountType: "FIXED", amountMinor: 8_000, categoryId: null },
        // 50% of the ORIGINAL 10,000 is 5,000, but only 2,000 is left.
        { id: "second", discountType: "PERCENT", percentBp: 5000, categoryId: null },
      ],
    );
    expect(r.applied.map((a) => a.amountMinor)).toEqual([8_000, 2_000]);
    expect(r.netMinor).toBe(0);
  });

  it("holds its invariants over random bills and discounts", () => {
    // mulberry32 — seeded, so a failure reproduces. (A plain LCG's low bits
    // cycle, and `x % 2` then alternates: the first draft of this test passed
    // against a mutation that let stacked discounts take a bill below zero.)
    let seed = 42;
    const rand = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
    };
    const cats = ["A", "B", "C", null];
    for (let run = 0; run < 2_000; run++) {
      const lines = Array.from({ length: 1 + rand(5) }, (_, i) => line(`l${i}`, rand(200_000), cats[rand(3)], rand(300)));
      const discounts: StandingDiscountLike[] = Array.from({ length: rand(4) }, (_, i) => {
        const type = STUDENT_DISCOUNT_TYPES[rand(STUDENT_DISCOUNT_TYPES.length)];
        const pct = type === "PERCENT" || ((type === "SIBLING" || type === "SCHOLARSHIP" || type === "STAFF_CHILD") && rand(2) === 0);
        return {
          id: `d${i}`,
          discountType: type,
          amountMinor: type === "WAIVER" || pct ? null : 1 + rand(150_000),
          percentBp: type !== "WAIVER" && pct ? 1 + rand(10_000) : null,
          maxAmountMinor: pct && rand(2) === 0 ? 1 + rand(50_000) : null,
          categoryId: cats[rand(4)],
        };
      });
      const r = discountsForBill(lines, discounts);
      const gross = lines.reduce((n, l) => n + l.amountMinor, 0);
      const applied = r.applied.reduce((n, a) => n + a.amountMinor, 0);
      expect(r.grossMinor).toBe(gross);
      expect(r.netMinor).toBe(gross - applied);
      expect(r.netMinor).toBeGreaterThanOrEqual(0);
      r.applied.forEach((a, k) => {
        const d = discounts[k];
        expect(Number.isInteger(a.amountMinor)).toBe(true);
        expect(a.amountMinor).toBeGreaterThanOrEqual(0);
        if (d.amountMinor != null) expect(a.amountMinor).toBeLessThanOrEqual(d.amountMinor);
        if (d.maxAmountMinor != null) expect(a.amountMinor).toBeLessThanOrEqual(d.maxAmountMinor);
        const reachable = lines.filter((l) => d.categoryId == null || l.categoryId === d.categoryId).reduce((n, l) => n + l.amountMinor, 0);
        expect(a.amountMinor).toBeLessThanOrEqual(reachable);
      });
    }
  });
});

describe("studentDiscountProblems", () => {
  it("accepts each type priced the way it is priced", () => {
    expect(studentDiscountProblems({ discountType: "FIXED", amountMinor: 500, reason: "agreed" })).toEqual([]);
    expect(studentDiscountProblems({ discountType: "PERCENT", percentBp: 1000, reason: "agreed" })).toEqual([]);
    expect(studentDiscountProblems({ discountType: "SIBLING", percentBp: 1000, maxAmountMinor: 9, reason: "third child" })).toEqual([]);
    expect(studentDiscountProblems({ discountType: "SCHOLARSHIP", amountMinor: 9, reason: "merit award" })).toEqual([]);
    expect(studentDiscountProblems({ discountType: "WAIVER", reason: "bereavement" })).toEqual([]);
  });

  it("refuses the shapes the database also refuses", () => {
    expect(studentDiscountProblems({ discountType: "SIBLING", amountMinor: 5, percentBp: 5, reason: "x y z" })).not.toEqual([]);
    expect(studentDiscountProblems({ discountType: "SIBLING", reason: "x y z" })).not.toEqual([]);
    expect(studentDiscountProblems({ discountType: "WAIVER", amountMinor: 5, reason: "x y z" })).not.toEqual([]);
    expect(studentDiscountProblems({ discountType: "PERCENT", percentBp: 10_001, reason: "x y z" })).not.toEqual([]);
    expect(studentDiscountProblems({ discountType: "FIXED", amountMinor: 5, maxAmountMinor: 5, reason: "x y z" })).not.toEqual([]);
    expect(studentDiscountProblems({ discountType: "FIXED", amountMinor: 5, reason: "" })).not.toEqual([]);
  });
});

describe("discountCoversPeriod", () => {
  it("a session-wide discount covers every bill of its session; a term one only that term's", () => {
    expect(discountCoversPeriod({ sessionId: "s", termId: null }, { sessionId: "s", termId: "t1" })).toBe(true);
    expect(discountCoversPeriod({ sessionId: "s", termId: "t1" }, { sessionId: "s", termId: "t1" })).toBe(true);
    expect(discountCoversPeriod({ sessionId: "s", termId: "t1" }, { sessionId: "s", termId: "t2" })).toBe(false);
    // A whole-session bill is not "term 1": a term discount does not reach it.
    expect(discountCoversPeriod({ sessionId: "s", termId: "t1" }, { sessionId: "s", termId: null })).toBe(false);
    expect(discountCoversPeriod({ sessionId: "s", termId: null }, { sessionId: "other", termId: null })).toBe(false);
  });
});

describe("describeDiscountTerms", () => {
  const fmt = (m: number) => `#${m}`;
  it("says what the approver is agreeing to", () => {
    expect(describeDiscountTerms({ discountType: "WAIVER" }, fmt)).toBe("the whole charge");
    expect(describeDiscountTerms({ discountType: "PERCENT", percentBp: 1250 }, fmt)).toBe("12.50% off");
    expect(describeDiscountTerms({ discountType: "SIBLING", percentBp: 1000, maxAmountMinor: 500 }, fmt)).toBe("10% off (at most #500 a bill)");
    expect(describeDiscountTerms({ discountType: "FIXED", amountMinor: 700 }, fmt)).toBe("#700 off each bill");
  });
});
