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
