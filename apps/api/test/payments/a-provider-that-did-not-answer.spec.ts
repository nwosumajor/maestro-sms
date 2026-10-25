/**
 * A provider that cannot be reached is a 503 that says nothing was charged —
 * never the raw `fetch failed` as a 500 "Internal server error", which left a
 * parent unsure whether they had paid. Found driving a real checkout on the
 * local stack while the network dropped. Both card providers, one rule.
 */
import { ServiceUnavailableException } from "@nestjs/common";
import { PaystackService } from "../../src/payments/paystack.service";
import { StripeService } from "../../src/payments/stripe.service";

describe("a provider that did not answer", () => {
  const realFetch = global.fetch;
  beforeEach(() => {
    process.env.PAYSTACK_SECRET_KEY = "sk_test_x";
    process.env.STRIPE_SECRET_KEY = "sk_test_x";
    global.fetch = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    global.fetch = realFetch;
    delete process.env.PAYSTACK_SECRET_KEY;
    delete process.env.STRIPE_SECRET_KEY;
  });

  const expectUnreachable = async (p: Promise<unknown>, provider: string) => {
    const err = (await p.catch((e) => e)) as ServiceUnavailableException;
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(err.getStatus()).toBe(503);
    expect(err.message).toBe(`The payment provider (${provider}) could not be reached, so nothing was charged. Try again in a moment.`);
    // The cause survives for the checkout record.
    expect((err as unknown as { cause?: Error }).cause?.message).toBe("fetch failed");
  };

  it("Paystack", async () => {
    await expectUnreachable(new PaystackService().initialize({ email: "a@b.c", amountMinor: 1_000, currency: "NGN", reference: "R1", metadata: {} } as never), "Paystack");
  });

  it("Stripe", async () => {
    await expectUnreachable(new StripeService().createCheckoutSession({ email: "a@b.c", amountMinor: 1_000, reference: "R2", description: "x", metadata: {} } as never), "Stripe");
  });
});
