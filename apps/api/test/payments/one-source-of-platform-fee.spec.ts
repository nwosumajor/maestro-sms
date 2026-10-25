/**
 * The platform's cut has ONE source: the operator's take-rate, sent as each
 * charge's `transaction_charge`. A subaccount is always created at 0% — a
 * percentage read from an env var was a second source, and Paystack applies it
 * exactly when a charge sends no transaction_charge (a take set to zero).
 */
import { PaystackService } from "../../src/payments/paystack.service";

describe("one source of the platform's fee", () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
    delete process.env.PAYSTACK_SECRET_KEY;
    delete process.env.PLATFORM_FEES_COMMISSION_PERCENT;
  });

  it("creates a subaccount at 0% even if the old env var is still set", async () => {
    process.env.PAYSTACK_SECRET_KEY = "sk_test_x";
    process.env.PLATFORM_FEES_COMMISSION_PERCENT = "7.5";
    let sent: Record<string, unknown> = {};
    global.fetch = (async (_u: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return { ok: true, status: 201, json: async () => ({ data: { subaccount_code: "ACCT_x", settlement_bank: "Test Bank" } }) } as unknown as Response;
    }) as unknown as typeof fetch;
    await new PaystackService().createSubaccount({ businessName: "S", bankCode: "058", accountNumber: "0123456789", changeId: "c1" });
    expect(sent.percentage_charge).toBe(0);
  });
});
