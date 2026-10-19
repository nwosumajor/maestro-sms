// =============================================================================
// Where one payment's money goes — the pure rule (finance stage 5b, plan §7.3)
// =============================================================================
// `planAllocation` is shared by the recording form's preview, the posting, and
// the approval of a payment that waited, so these three cannot disagree. Here:
// the order (chosen, else oldest due, then older, then id — a TOTAL order),
// that no bill takes more than it owes, that the rest is EXCESS (credit), and
// that a chosen id the pupil does not owe on is a problem, never skipped.
// =============================================================================

import { oldestDueFirst, planAllocation } from "@sms/types";

const inv = (id: string, due: string, outstanding: number, created = "2026-01-01") => ({ id, dueDate: due, createdAt: created, outstandingMinor: outstanding });

describe("where a payment goes", () => {
  const A = inv("a", "2027-01-10", 50_000);
  const B = inv("b", "2027-02-10", 30_000);
  const C = inv("c", "2027-03-10", 20_000);

  it("fills the oldest due first, each bill to at most what it owes", () => {
    expect(planAllocation([C, A, B], 60_000)).toEqual({ lines: [{ invoiceId: "a", amountMinor: 50_000 }, { invoiceId: "b", amountMinor: 10_000 }], excessMinor: 0, problems: [] });
  });

  it("follows the invoices chosen, in the order chosen, and nothing else", () => {
    expect(planAllocation([A, B, C], 25_000, ["c", "b"]).lines).toEqual([{ invoiceId: "c", amountMinor: 20_000 }, { invoiceId: "b", amountMinor: 5_000 }]);
    // Chosen bills full: the rest is excess even though A still owes.
    expect(planAllocation([A, B, C], 60_000, ["c"])).toMatchObject({ lines: [{ invoiceId: "c", amountMinor: 20_000 }], excessMinor: 40_000 });
  });

  it("what no bill owes is EXCESS — never silently spread or dropped", () => {
    const plan = planAllocation([A, B, C], 130_000);
    expect(plan.lines.reduce((n, l) => n + l.amountMinor, 0) + plan.excessMinor).toBe(130_000);
    expect(plan.excessMinor).toBe(30_000);
  });

  it("a chosen id that is not one of the pupil's open bills is a problem, and so is a duplicate", () => {
    expect(planAllocation([A, B], 1_000, ["zzz"]).problems).toEqual([expect.stringMatching(/not one of this pupil's open invoices/)]);
    expect(planAllocation([A, B], 1_000, ["a", "a"]).problems).toEqual([expect.stringMatching(/chosen twice/)]);
    expect(planAllocation([A], 0).problems).toEqual([expect.stringMatching(/above zero/)]);
  });

  it("skips a bill with nothing owing, and the order is TOTAL — ties broken by age then id", () => {
    const paid = inv("p", "2026-12-01", 0);
    expect(planAllocation([paid, A], 1_000).lines).toEqual([{ invoiceId: "a", amountMinor: 1_000 }]);
    const t1 = inv("t2", "2027-01-01", 1, "2026-05-01");
    const t2 = inv("t1", "2027-01-01", 1, "2026-05-01");
    const t3 = inv("t0", "2027-01-01", 1, "2026-04-01");
    expect(oldestDueFirst([t1, t2, t3]).map((i) => i.id)).toEqual(["t0", "t1", "t2"]);
    expect(oldestDueFirst([t3, t2, t1]).map((i) => i.id)).toEqual(["t0", "t1", "t2"]);
  });
});
