// =============================================================================
// What makes two webhook deliveries the SAME event (finance stage 4)
// =============================================================================
// The inbox de-duplicates on this identity. Too loose and two DIFFERENT events
// collapse — the second is silently never processed, the dangerous direction.
// Too tight and a retry is processed twice — tolerable, because settlement is
// idempotent on the reference. These pin both directions per rail, using the
// shapes each provider publishes.
// =============================================================================

import { payloadHash, paystackEventId, stripeEventId } from "../../src/payments/webhook-event-id";

describe("Paystack (sends no event id)", () => {
  const charge = { event: "charge.success", data: { id: 302961, reference: "PAY-ab12cd34-1", amount: 50000, currency: "NGN" } };

  it("a redelivery of one charge is the same event", () => {
    const again = JSON.parse(JSON.stringify(charge));
    expect(paystackEventId(again, payloadHash(again))).toBe(paystackEventId(charge, payloadHash(charge)));
    expect(paystackEventId(charge, payloadHash(charge))).toBe("charge.success:302961");
  });

  it("two different transactions, or two event types about one, are different events", () => {
    const other = { ...charge, data: { ...charge.data, id: 302962 } };
    expect(paystackEventId(other, payloadHash(other))).not.toBe(paystackEventId(charge, payloadHash(charge)));
    const refund = { ...charge, event: "refund.processed" };
    expect(paystackEventId(refund, payloadHash(refund))).not.toBe(paystackEventId(charge, payloadHash(charge)));
  });

  it("dispute REMINDERS repeat for one dispute — each distinct one is its own event", () => {
    const remind1 = { event: "charge.dispute.remind", data: { id: 77, due_at: "2026-10-20T00:00:00Z" } };
    const remind2 = { event: "charge.dispute.remind", data: { id: 77, due_at: "2026-10-22T00:00:00Z" } };
    const id1 = paystackEventId(remind1, payloadHash(remind1));
    expect(id1).not.toBe(paystackEventId(remind2, payloadHash(remind2)));
    // …while an identical redelivery of one reminder still matches itself.
    expect(paystackEventId({ ...remind1 }, payloadHash({ ...remind1 }))).toBe(id1);
  });

  it("no object id: no identity, so never de-duplicated (downstream idempotency remains)", () => {
    expect(paystackEventId({ event: "charge.success", data: {} }, "h")).toBeNull();
    expect(paystackEventId(null, "h")).toBeNull();
  });
});

describe("Stripe (every event carries evt_…)", () => {
  it("uses the event id, and refuses anything not shaped like one", () => {
    expect(stripeEventId({ id: "evt_1Q2w3E4r5T6y" })).toBe("evt_1Q2w3E4r5T6y");
    expect(stripeEventId({ id: "cs_test_123" })).toBeNull();
    expect(stripeEventId({})).toBeNull();
  });
});
