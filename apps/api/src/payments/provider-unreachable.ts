import { ServiceUnavailableException } from "@nestjs/common";

/**
 * A checkout the provider could not be ASKED for — the network dropped, or it
 * did not answer in time. Nothing was created at the provider, so nothing was
 * charged: say that, as a 503 the payer can act on ("try again"), instead of
 * letting the raw `fetch failed` escape as a 500 "Internal server error", which
 * leaves a parent wondering whether they paid. The technical cause rides along
 * (`cause`), so the checkout record still says what actually happened.
 */
export function providerUnreachable(provider: "Paystack" | "Stripe", err: unknown): ServiceUnavailableException {
  return new ServiceUnavailableException(
    `The payment provider (${provider}) could not be reached, so nothing was charged. Try again in a moment.`,
    { cause: err },
  );
}
