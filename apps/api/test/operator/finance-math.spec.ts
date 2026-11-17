// =============================================================================
// Platform finance — the arithmetic, checked by hand
// =============================================================================
// Every figure on /operator/finance comes out of these functions. Each case is
// a sum a person can redo on paper, because a margin nobody can re-derive is a
// number nobody should act on.
// =============================================================================

import { DEFAULT_PLATFORM_COSTS, financeLine, type PlatformCostRates } from "@sms/types";
import {
  addMonths,
  allocateByWeight,
  buildMonthRows,
  gatewayFeeMinor,
  messagingCostMinor,
  monthFraction,
  monthStart,
  storageCostMinor,
  type MonthFacts,
} from "../../src/operator/finance-math";

const NGN = { currency: "NGN", percentBp: 150, flatMinor: 10_000, capMinor: 200_000 };

describe("gatewayFeeMinor", () => {
  it("is the percentage plus the flat part", () => {
    // 1.5% of 1,000,000 = 15,000, + 10,000 flat.
    expect(gatewayFeeMinor(1_000_000, NGN)).toBe(25_000);
  });
  it("never exceeds the cap", () => {
    expect(gatewayFeeMinor(100_000_000, NGN)).toBe(200_000);
  });
  it("is uncapped when the cap is null", () => {
    expect(gatewayFeeMinor(100_000_000, { ...NGN, capMinor: null })).toBe(1_510_000);
  });
  it("is zero for a currency with no stated rate — never another currency's", () => {
    expect(gatewayFeeMinor(1_000_000, undefined)).toBe(0);
  });
  it("never exceeds the charge itself", () => {
    expect(gatewayFeeMinor(5_000, NGN)).toBe(5_000);
  });
});

describe("messagingCostMinor", () => {
  it("prices each channel per thousand", () => {
    // 2,500 SMS at 400,000/1000 = 1,000,000; 1,000 WhatsApp at 90,000 = 90,000;
    // 10,000 email at 6,000/1000 = 60,000.
    expect(
      messagingCostMinor(
        { sms: 2_500, whatsapp: 1_000, email: 10_000 },
        { smsPer1000Minor: 400_000, whatsappPer1000Minor: 90_000, emailPer1000Minor: 6_000 },
      ),
    ).toBe(1_150_000);
  });
  it("keeps a price below one minor unit per message", () => {
    // 60 per thousand: 7 emails cost 0.42 -> 0, 9 cost 0.54 -> 1.
    const r = { smsPer1000Minor: 0, whatsappPer1000Minor: 0, emailPer1000Minor: 60 };
    expect(messagingCostMinor({ sms: 0, whatsapp: 0, email: 7 }, r)).toBe(0);
    expect(messagingCostMinor({ sms: 0, whatsapp: 0, email: 9 }, r)).toBe(1);
  });
});

describe("storageCostMinor", () => {
  it("is gigabytes x the monthly price x the part of the month elapsed", () => {
    expect(storageCostMinor(5 * 1024 ** 3, 3_000, 1)).toBe(15_000);
    expect(storageCostMinor(5 * 1024 ** 3, 3_000, 0.5)).toBe(7_500);
  });
});

describe("allocateByWeight", () => {
  it("splits in proportion", () => {
    const out = allocateByWeight(1_000, new Map([["a", 300], ["b", 100]]));
    expect(out.get("a")).toBe(750);
    expect(out.get("b")).toBe(250);
  });
  it("adds up to the bill EXACTLY when the shares do not divide", () => {
    const weights = new Map([["a", 1], ["b", 1], ["c", 1]]);
    const out = allocateByWeight(100, weights);
    expect([...out.values()].reduce((n, v) => n + v, 0)).toBe(100);
    expect([...out.values()].sort()).toEqual([33, 33, 34]);
  });
  it("adds up across thousands of uneven schools", () => {
    const weights = new Map<string, number>();
    for (let i = 0; i < 5_000; i++) weights.set(`s${String(i).padStart(4, "0")}`, (i * 37) % 1_201);
    const out = allocateByWeight(987_654_321, weights);
    expect([...out.values()].reduce((n, v) => n + v, 0)).toBe(987_654_321);
  });
  it("gives a school with nobody on roll nothing, while others have pupils", () => {
    const out = allocateByWeight(1_000, new Map([["a", 0], ["b", 10]]));
    expect(out.get("a")).toBe(0);
    expect(out.get("b")).toBe(1_000);
  });
  it("splits equally when NO school has a pupil — the bill is still owed", () => {
    const out = allocateByWeight(1_001, new Map([["a", 0], ["b", 0]]));
    expect([...out.values()].reduce((n, v) => n + v, 0)).toBe(1_001);
    expect(Math.abs((out.get("a") ?? 0) - (out.get("b") ?? 0))).toBe(1);
  });
  it("is the same split on every run", () => {
    const w = new Map([["b", 1], ["a", 1], ["c", 1]]);
    expect([...allocateByWeight(100, w)]).toEqual([...allocateByWeight(100, new Map([...w].reverse()))]);
  });
});

describe("months", () => {
  it("monthStart and addMonths work in UTC and cross a year", () => {
    const m = monthStart(new Date("2026-11-16T07:00:00Z"));
    expect(m.toISOString()).toBe("2026-11-01T00:00:00.000Z");
    expect(addMonths(m, 2).toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(addMonths(m, -11).toISOString()).toBe("2025-12-01T00:00:00.000Z");
  });
  it("monthFraction is the part elapsed, and 1 once the month has ended", () => {
    const nov = new Date("2026-11-01T00:00:00Z");
    expect(monthFraction(nov, new Date("2026-11-16T00:00:00Z"))).toBeCloseTo(0.5, 5);
    expect(monthFraction(nov, new Date("2026-12-01T00:00:00Z"))).toBe(1);
    expect(monthFraction(nov, new Date("2027-03-01T00:00:00Z"))).toBe(1);
  });
});

describe("buildMonthRows", () => {
  const rates: PlatformCostRates = {
    smsPer1000Minor: 400_000,
    whatsappPer1000Minor: 0,
    emailPer1000Minor: 6_000,
    storagePerGbMonthMinor: 3_000,
    infraMonthlyMinor: 1_000_000,
    gatewayFees: [NGN, { currency: "USD", percentBp: 290, flatMinor: 30, capMinor: null }],
  };
  const facts: MonthFacts = {
    pupils: new Map([["A", 300], ["B", 100], ["C", 0]]),
    subscriptionPayments: [
      { schoolId: "A", currency: "NGN", amountMinor: 1_000_000 },
      { schoolId: "A", currency: "NGN", amountMinor: 2_000_000 },
      { schoolId: "B", currency: "USD", amountMinor: 10_000 },
      { schoolId: "GONE", currency: "NGN", amountMinor: 999 },
    ],
    creditPurchases: [{ schoolId: "A", currency: "NGN", amountMinor: 500_000 }],
    takeRate: [{ schoolId: "B", currency: "NGN", feeMinor: 40_000, payments: 20 }],
    commissions: [{ schoolId: "A", currency: "NGN", amountMinor: 50_000 }],
    messages: [
      { schoolId: "A", channel: "SMS", count: 1_000 },
      { schoolId: "A", channel: "EMAIL", count: 2_000 },
      { schoolId: "B", channel: "PUSH", count: 9_999 },
    ],
    storageBytes: new Map([["A", 2 * 1024 ** 3]]),
  };
  const rows = buildMonthRows(facts, rates, "NGN", 1);
  const at = (s: string, c: string) => rows.find((r) => r.schoolId === s && r.currency === c)!;

  it("gives EVERY school a home-currency row, income or not", () => {
    expect(at("C", "NGN")).toMatchObject({ pupils: 0, subscriptionMinor: 0, infraCostMinor: 0 });
  });
  it("sums a school's income and charges the gateway fee per CHARGE", () => {
    const a = at("A", "NGN");
    expect(a.subscriptionMinor).toBe(3_000_000);
    expect(a.subscriptionPayments).toBe(2);
    expect(a.creditSalesMinor).toBe(500_000);
    // 25,000 + 40,000 on the two subscription charges, 17,500 on the bundle.
    expect(a.gatewayFeeMinor).toBe(25_000 + 40_000 + 17_500);
    expect(a.commissionMinor).toBe(50_000);
  });
  it("prices messages, storage and the shared hosting bill", () => {
    const a = at("A", "NGN");
    expect(a.messagingCostMinor).toBe(400_000 + 12_000);
    expect(a.storageCostMinor).toBe(6_000);
    // 300 of 400 pupils.
    expect(a.infraCostMinor).toBe(750_000);
    expect(at("B", "NGN").infraCostMinor).toBe(250_000);
  });
  it("keeps another currency on its OWN row, with the fee in that currency", () => {
    const usd = at("B", "USD");
    expect(usd.subscriptionMinor).toBe(10_000);
    expect(usd.gatewayFeeMinor).toBe(290 + 30);
    // None of the home-currency costs leak onto it.
    expect(usd.infraCostMinor + usd.messagingCostMinor + usd.storageCostMinor).toBe(0);
    expect(at("B", "NGN").subscriptionMinor).toBe(0);
  });
  it("charges NO gateway fee on the take-rate — the school's subaccount bears it", () => {
    const b = at("B", "NGN");
    expect(b.takeRateMinor).toBe(40_000);
    expect(b.takeRatePayments).toBe(20);
    expect(b.gatewayFeeMinor).toBe(0);
  });
  it("does not count a channel that costs nothing (push)", () => {
    const b = at("B", "NGN");
    expect(b.smsCount + b.whatsappCount + b.emailCount).toBe(0);
  });
  it("drops a fact about a school that is not a customer school", () => {
    expect(rows.some((r) => r.schoolId === "GONE")).toBe(false);
  });
  it("scales only the TIME costs for a month still running", () => {
    const half = buildMonthRows(facts, rates, "NGN", 0.5);
    const a = half.find((r) => r.schoolId === "A" && r.currency === "NGN")!;
    expect(a.infraCostMinor).toBe(375_000);
    expect(a.storageCostMinor).toBe(3_000);
    expect(a.messagingCostMinor).toBe(412_000);
    expect(a.gatewayFeeMinor).toBe(82_500);
  });
  it("with no rate card every cost is zero and income is untouched", () => {
    const none = buildMonthRows(facts, DEFAULT_PLATFORM_COSTS, "NGN", 1);
    const a = none.find((r) => r.schoolId === "A" && r.currency === "NGN")!;
    expect(a.subscriptionMinor).toBe(3_000_000);
    expect(a.gatewayFeeMinor + a.messagingCostMinor + a.storageCostMinor + a.infraCostMinor).toBe(0);
  });
});

describe("financeLine", () => {
  it("is the one definition of income, cost and margin", () => {
    const l = financeLine({
      subscriptionMinor: 3_000_000,
      takeRateMinor: 40_000,
      creditSalesMinor: 500_000,
      gatewayFeeMinor: 82_500,
      commissionMinor: 50_000,
      messagingCostMinor: 412_000,
      storageCostMinor: 6_000,
      infraCostMinor: 750_000,
    });
    expect(l.incomeMinor).toBe(3_540_000);
    expect(l.costMinor).toBe(1_300_500);
    expect(l.marginMinor).toBe(2_239_500);
  });
});
