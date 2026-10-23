// The pure rule behind a family's fees at a glance (finance stage 8a).
import { summarisePupilFees, type PupilFeeInvoiceFacts } from "@sms/types";

const inv = (o: Partial<PupilFeeInvoiceFacts>): PupilFeeInvoiceFacts => ({
  id: o.reference ?? "i", reference: "INV", currency: "NGN", status: "ISSUED", dueOn: "2026-10-20", totalMinor: 1000, paidMinor: 0, pendingMinor: 0, ...o,
});

describe("summarisePupilFees", () => {
  it("a bill due TODAY is not late — late starts the day after", () => {
    const [s] = summarisePupilFees([inv({ dueOn: "2026-10-20" })], [], [], "2026-10-20");
    expect(s).toMatchObject({ overdueMinor: 0, notYetDueMinor: 1000, overdueInvoices: 0, nextDue: { dueOn: "2026-10-20" } });
    const [late] = summarisePupilFees([inv({ dueOn: "2026-10-19" })], [], [], "2026-10-20");
    expect(late).toMatchObject({ overdueMinor: 1000, nextDue: null });
  });

  it("the next bill due is the soonest not yet late, with what is LEFT on it; a paid one is skipped", () => {
    const [s] = summarisePupilFees(
      [
        inv({ reference: "B", dueOn: "2026-11-30", paidMinor: 400 }),
        inv({ reference: "A", dueOn: "2026-11-01", paidMinor: 1000 }),
        inv({ reference: "C", dueOn: "2026-12-30" }),
      ],
      [], [], "2026-10-20",
    );
    expect(s.nextDue).toEqual({ invoiceId: "B", reference: "B", dueOn: "2026-11-30", outstandingMinor: 600 });
    expect(s.outstandingMinor).toBe(1600);
  });

  it("money awaiting approval is not owed and not paid; a pending REFUND does not make a bill owe more", () => {
    const [s] = summarisePupilFees([inv({ pendingMinor: 300 }), inv({ reference: "R", pendingMinor: -200 })], [], [], "2026-10-01");
    expect(s).toMatchObject({ outstandingMinor: 700 + 1000, pendingMinor: 100 });
  });

  it("each currency is its own figure, and a currency with only credit or recent payments still appears", () => {
    const out = summarisePupilFees([inv({ currency: "USD", totalMinor: 50 })], [{ currency: "GHS", balanceMinor: 25 }], [{ currency: "NGN", minor: 900 }], "2026-10-01");
    expect(out.map((c) => [c.currency, c.outstandingMinor, c.creditMinor, c.paidRecentlyMinor])).toEqual([
      ["GHS", 0, 25, 0],
      ["NGN", 0, 0, 900],
      ["USD", 50, 0, 0],
    ]);
  });
});
