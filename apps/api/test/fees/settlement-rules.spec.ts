// =============================================================================
// The settlement rules (finance stage 7c) — matching and the template, exactly
// =============================================================================
// Two pure rules carry every settlement: what a settled charge turned out to be
// (`matchSettlementLine`), and how a line of the template is read
// (`parseSettlementCsv`). Both are shared by the browser and the API, so they
// are pinned here directly.
// =============================================================================

import { majorCellToMinor, matchSettlementLine, parseSettlementCsv, SETTLEMENT_CSV_TEMPLATE } from "@sms/types";

describe("matchSettlementLine — what a settled charge turned out to be", () => {
  const pay = (over: Partial<{ status: string; kind: string; currency: string; amountMinor: number; chargedMinor: number | null }> = {}) => ({
    status: "POSTED", kind: "PAYMENT", currency: "NGN", amountMinor: 1_500_000, chargedMinor: null, ...over,
  });
  const line = { currency: "NGN", amountMinor: 1_500_000, otherOfOurs: false, alreadySettled: false };

  it("matches a posted payment for exactly what was charged", () => {
    expect(matchSettlementLine({ ...line, payment: pay() })).toEqual({ status: "MATCHED", expectedMinor: 1_500_000 });
  });

  it("expects what the GATEWAY was asked to charge — the bill plus a fee the payer bore", () => {
    expect(matchSettlementLine({ ...line, amountMinor: 1_522_500, payment: pay({ chargedMinor: 1_522_500 }) })).toEqual({ status: "MATCHED", expectedMinor: 1_522_500 });
    expect(matchSettlementLine({ ...line, payment: pay({ chargedMinor: 1_522_500 }) })).toEqual({ status: "AMOUNT_MISMATCH", expectedMinor: 1_522_500 });
  });

  it("names a payment held but not posted, a currency it is not, a duplicate, ours-but-not-a-bill, and nothing", () => {
    expect(matchSettlementLine({ ...line, payment: pay({ status: "PENDING_APPROVAL" }) }).status).toBe("NOT_POSTED");
    expect(matchSettlementLine({ ...line, payment: pay({ kind: "REFUND" }) }).status).toBe("NOT_POSTED");
    expect(matchSettlementLine({ ...line, payment: pay({ currency: "GHS" }) })).toEqual({ status: "CURRENCY_MISMATCH", expectedMinor: null });
    expect(matchSettlementLine({ ...line, alreadySettled: true, payment: pay() }).status).toBe("DUPLICATE");
    expect(matchSettlementLine({ ...line, payment: null, otherOfOurs: true }).status).toBe("OTHER");
    expect(matchSettlementLine({ ...line, payment: null }).status).toBe("UNMATCHED");
  });
});

describe("majorCellToMinor — money read exactly, by the currency", () => {
  it("reads the currency's own decimals and refuses a figure it would have to round", () => {
    expect(majorCellToMinor("15000.00", "NGN")).toBe(1_500_000);
    expect(majorCellToMinor("15,000.5", "NGN")).toBe(1_500_050);
    expect(majorCellToMinor("15.005", "NGN")).toBeNull();
    // The CFA franc has no minor unit: 1500 is 1500, and 1500.5 is not a franc figure.
    expect(majorCellToMinor("1500", "XOF")).toBe(1500);
    expect(majorCellToMinor("1500.5", "XOF")).toBeNull();
    expect(majorCellToMinor("-5", "NGN")).toBeNull();
    expect(majorCellToMinor("1e5", "NGN")).toBeNull();
  });
});

describe("parseSettlementCsv — the template, read whole or not at all", () => {
  it("refuses a line larger than one charge can be — a day's TOTAL typed as a charge — naming the line", () => {
    const r = parseSettlementCsv(["settlement_id,settled_on,currency,reference,amount,fee", "S1,2026-10-01,NGN,R1,30000000.00,0"].join("\n"));
    expect(r.settlements).toEqual([]);
    expect(r.errors).toEqual([{ line: 2, message: expect.stringMatching(/larger than one charge can be/) }]);
  });

  it("reads its own worked example into one settlement of two lines", () => {
    const r = parseSettlementCsv(SETTLEMENT_CSV_TEMPLATE);
    expect(r.errors).toEqual([]);
    expect(r.settlements).toEqual([
      { providerSettlementId: "STL-2026-0042", settledOn: "2026-10-15", currency: "NGN", lines: [
        { reference: "PSK-7f3a9c", amountMinor: 1_500_000, feeMinor: 22_500 },
        { reference: "PSK-b81d04", amountMinor: 450_000, feeMinor: 6_750 },
      ] },
    ]);
  });

  it("names every bad line with its number and why", () => {
    const csv = [
      "settlement_id,settled_on,currency,reference,amount,fee",
      "S1,2026-02-30,NGN,R1,100.00,1.00",
      "S2,2026-03-01,NGN,R2,100.00,200.00",
      "S3,2026-03-01,NGN,R3,1.234,0",
      "S4,2026-03-01,NGN,R4,100.00,0",
      "S4,2026-03-02,NGN,R5,100.00,0",
      "S5,2026-03-01,NGN,R6,100.00,0",
      "S5,2026-03-01,NGN,R6,100.00,0",
      '"S6","2026-03-01","ngn","R7","1,500.00","0"',
    ].join("\n");
    const r = parseSettlementCsv(csv);
    expect(r.errors.map((e) => e.line)).toEqual([2, 3, 4, 6, 8]);
    expect(r.errors[0].message).toMatch(/not a real YYYY-MM-DD day/);
    expect(r.errors[1].message).toMatch(/no larger than the amount/);
    expect(r.errors[3].message).toMatch(/one settlement is one day and one currency/);
    expect(r.errors[4].message).toMatch(/appears twice/);
    // Quoted cells, a thousands comma and a lower-case code are read as a sheet writes them.
    expect(r.settlements.find((s) => s.providerSettlementId === "S6")).toEqual({ providerSettlementId: "S6", settledOn: "2026-03-01", currency: "NGN", lines: [{ reference: "R7", amountMinor: 150_000, feeMinor: 0 }] });
  });

  it("refuses a file without the template's columns", () => {
    expect(parseSettlementCsv("ref,amount\nR1,100").errors[0].message).toMatch(/Missing column\(s\): settlement_id, settled_on, currency, reference, fee/);
  });
});
