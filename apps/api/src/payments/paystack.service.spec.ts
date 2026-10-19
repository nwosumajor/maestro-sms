import { PaystackService } from "./paystack.service";

// A refund back to the card has THREE outcomes, not two. Folding "no answer"
// into "failed" is the defect this replaced: the office was told to return the
// money by hand while Paystack, which had the request, refunded the card too.
describe("PaystackService.createRefund", () => {
  const service = new PaystackService();
  const realFetch = global.fetch;
  const input = { transactionReference: "PAY-abc123", amountMinor: 300000, currency: "NGN", merchantNote: "RFD-2026-000007" };
  const answer = (status: number, body: unknown) =>
    (async () => ({ ok: status < 400, status, json: async () => body }) as unknown as Response) as unknown as typeof fetch;

  afterEach(() => {
    delete process.env.PAYSTACK_SECRET_KEY;
    global.fetch = realFetch;
  });

  it("refuses without calling anybody when the provider is not configured", async () => {
    await expect(service.createRefund(input)).resolves.toMatchObject({ outcome: "REJECTED" });
  });

  it("sends the ORIGINAL transaction, the amount, the currency and our refund number — and nothing that could redirect it", async () => {
    process.env.PAYSTACK_SECRET_KEY = "sk_test";
    let captured: { url: string; init: RequestInit } | null = null;
    global.fetch = (async (url: string, init: RequestInit) => {
      captured = { url, init };
      return { ok: true, status: 200, json: async () => ({ status: true, data: { id: 3018284, status: "pending" } }) } as unknown as Response;
    }) as unknown as typeof fetch;
    await expect(service.createRefund(input)).resolves.toEqual({ outcome: "ACCEPTED", refundId: "3018284", status: "pending" });
    expect(captured!.url).toBe("https://api.paystack.co/refund");
    expect(JSON.parse(String(captured!.init.body))).toEqual({ transaction: "PAY-abc123", amount: 300000, currency: "NGN", merchant_note: "RFD-2026-000007" });
  });

  it("calls a definite NO from the provider REJECTED — nothing was created", async () => {
    process.env.PAYSTACK_SECRET_KEY = "sk_test";
    global.fetch = answer(400, { status: false, message: "Transaction has been fully reversed" });
    await expect(service.createRefund(input)).resolves.toEqual({ outcome: "REJECTED", error: "Transaction has been fully reversed" });
  });

  it("calls no answer, a 5xx or an unreadable body UNKNOWN — never a failure", async () => {
    process.env.PAYSTACK_SECRET_KEY = "sk_test";
    global.fetch = (async () => {
      throw new Error("The operation was aborted due to timeout");
    }) as unknown as typeof fetch;
    await expect(service.createRefund(input)).resolves.toMatchObject({ outcome: "UNKNOWN" });
    global.fetch = answer(502, null);
    await expect(service.createRefund(input)).resolves.toMatchObject({ outcome: "UNKNOWN" });
    global.fetch = answer(200, { status: true, data: {} }); // accepted, but no id to follow it by
    await expect(service.createRefund(input)).resolves.toMatchObject({ outcome: "UNKNOWN" });
  });
});

describe("PaystackService.findRefundByNote", () => {
  const service = new PaystackService();
  const realFetch = global.fetch;
  afterEach(() => {
    delete process.env.PAYSTACK_SECRET_KEY;
    global.fetch = realFetch;
  });
  const since = new Date("2026-10-01T00:00:00Z");

  it("finds our refund by its number, and says NONE only when every page was read", async () => {
    process.env.PAYSTACK_SECRET_KEY = "sk_test";
    global.fetch = (async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: 1, merchant_note: "RFD-OTHER", status: "processed", amount: 5 }, { id: 2, merchant_note: "RFD-2026-000007", status: "processing", amount: 300000 }] }) })) as unknown as typeof fetch;
    await expect(service.findRefundByNote({ merchantNote: "RFD-2026-000007", since })).resolves.toEqual({ refundId: "2", status: "processing", amountMinor: 300000 });
    await expect(service.findRefundByNote({ merchantNote: "RFD-2026-000099", since })).resolves.toBe("NONE");
  });

  it("does not claim absence when it could not ask", async () => {
    process.env.PAYSTACK_SECRET_KEY = "sk_test";
    global.fetch = (async () => ({ ok: false, status: 503, json: async () => ({}) })) as unknown as typeof fetch;
    await expect(service.findRefundByNote({ merchantNote: "RFD-1", since })).resolves.toBeNull();
  });
});

// Settlements (finance 7c) — read DEFENSIVELY, and never claimed complete when
// a page or a line could not be read: a settlement recorded from part of its
// charges is a total that is wrong in a way nobody sees.
describe("PaystackService settlements", () => {
  const service = new PaystackService();
  const realFetch = global.fetch;
  afterEach(() => {
    delete process.env.PAYSTACK_SECRET_KEY;
    global.fetch = realFetch;
  });
  const window = { from: new Date("2026-10-01T00:00:00Z"), to: new Date("2026-10-08T00:00:00Z") };

  it("reads a settlement as documented — its id, status, day, total and the subaccount it was paid to (object or code)", async () => {
    process.env.PAYSTACK_SECRET_KEY = "sk_test";
    let url = "";
    global.fetch = (async (u: string) => {
      url = u;
      return { ok: true, status: 200, json: async () => ({ data: [
        { id: 3080, status: "success", currency: "ngn", total_amount: 2_360_000, settlement_date: "2026-10-05T00:00:00.000Z", subaccount: { subaccount_code: "ACCT_x" } },
        { id: 3081, status: "processing", currency: "NGN", settlement_date: "2026-10-06", subaccount: "ACCT_y" },
        { id: 3082, status: "success", currency: "NGN", settlement_date: "not a date", subaccount: null },
      ] }) } as unknown as Response;
    }) as unknown as typeof fetch;
    const r = await service.listSettlements(window);
    expect(url).toContain("/settlement?perPage=100&page=1&from=2026-10-01");
    expect(r).toEqual({ complete: true, settlements: [
      { id: "3080", status: "success", currency: "NGN", settledOn: "2026-10-05", totalMinor: 2_360_000, subaccountCode: "ACCT_x" },
      { id: "3081", status: "processing", currency: "NGN", settledOn: "2026-10-06", totalMinor: null, subaccountCode: "ACCT_y" },
      { id: "3082", status: "success", currency: "NGN", settledOn: null, totalMinor: null, subaccountCode: null },
    ] });
  });

  it("says INCOMPLETE when a page fails, rather than handing back a short list as the whole", async () => {
    process.env.PAYSTACK_SECRET_KEY = "sk_test";
    let n = 0;
    global.fetch = (async () => {
      n += 1;
      if (n === 1) return { ok: true, status: 200, json: async () => ({ data: Array.from({ length: 100 }, (_, i) => ({ id: i, status: "success" })) }) } as unknown as Response;
      return { ok: false, status: 502, json: async () => ({}) } as unknown as Response;
    }) as unknown as typeof fetch;
    const r = await service.listSettlements(window);
    expect(r.complete).toBe(false);
    expect(r.settlements).toHaveLength(100);
  });

  it("reads a settlement's charges, and calls a charge without a reference or amount an INCOMPLETE read", async () => {
    process.env.PAYSTACK_SECRET_KEY = "sk_test";
    global.fetch = (async () => ({ ok: true, status: 200, json: async () => ({ data: [
      { reference: "PSK-1", amount: 1_500_000, fees: 22_500, currency: "NGN", subaccount: { subaccount_code: "ACCT_x" } },
      { reference: "PSK-2", amount: 450_000, currency: "NGN" },
    ] }) })) as unknown as typeof fetch;
    expect(await service.listSettlementTransactions("3080")).toEqual({ complete: true, lines: [
      { reference: "PSK-1", amountMinor: 1_500_000, feeMinor: 22_500, currency: "NGN", subaccountCode: "ACCT_x" },
      { reference: "PSK-2", amountMinor: 450_000, feeMinor: 0, currency: "NGN", subaccountCode: null },
    ] });
    global.fetch = (async () => ({ ok: true, status: 200, json: async () => ({ data: [{ amount: 5 }] }) })) as unknown as typeof fetch;
    expect((await service.listSettlementTransactions("3080")).complete).toBe(false);
  });

  it("reads nothing, and claims nothing complete, when the provider is not configured", async () => {
    expect(await service.listSettlements(window)).toEqual({ settlements: [], complete: false });
    expect(await service.listSettlementTransactions("1")).toEqual({ lines: [], complete: false });
  });
});
