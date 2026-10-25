// =============================================================================
// A refund goes back to THIS invoice's charge — confirmed by the gateway
// =============================================================================
// Finding F22 (Claude Security scan 2026-10-14). An approved refund was pushed
// to Paystack against the newest POSTED CARD payment's reference — and a MANUAL
// payment can be recorded as CARD with any reference staff type. So a refund
// could be aimed at any transaction on the platform's shared account. The
// gateway's own verify must now confirm the charge was for this invoice at
// this school and covers the amount. Plus F29: one paid credit bundle credited
// once, however many verify calls race.
//
// Since stage 7a the check lives on RefundService and is asked of the PAYMENT a
// refund request names (its own reference and invoice), before the request is
// accepted and again before it is sent — no longer of whichever card charge on
// the invoice looked big enough. The property is the same.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "refund-anchor-spec-secret-0123456789abcdef";

import { RefundService } from "../../src/fees/refund.service";
import { MessageCreditsService } from "../../src/notifications/message-credits.service";
import { invoiceSealFields, sealCheckout } from "../../src/payments/checkout-seal";

const SCHOOL = "11111111-1111-1111-1111-111111111111";

describe("F22 — a card refund's charge is confirmed as ours by the provider", () => {
  const anchor = (verified: unknown) => {
    const svc = Object.assign(Object.create(RefundService.prototype), {
      paystack: { verifyTransaction: jest.fn(async () => verified) },
    }) as RefundService;
    return (ref: string, amount = 10_000) =>
      (svc as unknown as { anchorIsOurs(r: string, i: string, s: string, a: number): Promise<boolean> }).anchorIsOurs(ref, "inv-1", SCHOOL, amount);
  };
  const sealed = (over: Partial<{ invoiceId: string; schoolId: string }> = {}) => ({
    kind: "invoice",
    invoiceId: over.invoiceId ?? "inv-1",
    schoolId: over.schoolId ?? SCHOOL,
    payerId: "p",
    invoiceAmountMinor: 10_000,
    platformFeeMinor: 0,
    seal: sealCheckout(
      invoiceSealFields({ reference: "PAY-1", invoiceId: over.invoiceId ?? "inv-1", schoolId: over.schoolId ?? SCHOOL, payerId: "p", invoiceAmountMinor: 10_000, platformFeeMinor: 0, chargedMinor: 10_000, currency: "NGN" }),
    ),
  });
  const ok = (metadata: unknown, amountMinor = 10_000) => ({ status: "success", amountMinor, currency: "NGN", metadata });

  it("refuses a reference the gateway does not know", async () => {
    await expect(anchor(null)("TYPED-BY-STAFF")).resolves.toBe(false);
  });

  it("refuses ANOTHER school's or another invoice's real charge", async () => {
    await expect(anchor(ok(sealed({ schoolId: "22222222-2222-2222-2222-222222222222" })))("PAY-1")).resolves.toBe(false);
    await expect(anchor(ok(sealed({ invoiceId: "inv-9" })))("PAY-1")).resolves.toBe(false);
  });

  it("refuses a charge smaller than the refund", async () => {
    await expect(anchor(ok(sealed(), 10_000))("PAY-1", 20_000)).resolves.toBe(false);
  });

  it("accepts this invoice's own sealed charge", async () => {
    await expect(anchor(ok(sealed()))("PAY-1")).resolves.toBe(true);
  });

  it("accepts a pre-seal charge only when its metadata names this invoice and school", async () => {
    await expect(anchor(ok({ kind: "invoice", invoiceId: "inv-1", schoolId: SCHOOL }))("PAY-OLD")).resolves.toBe(true);
    await expect(anchor(ok({ kind: "invoice", invoiceId: "inv-2", schoolId: SCHOOL }))("PAY-OLD")).resolves.toBe(false);
  });
});

describe("F29 — one bundle, credited once", () => {
  const p2002 = Object.assign(new Error("Unique constraint failed"), { code: "P2002" });

  it("a racing second purchase insert is the duplicate the check is for, not an error", async () => {
    const svc = Object.assign(Object.create(MessageCreditsService.prototype), {
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      db: { runAsTenant: async (_c: unknown, fn: (t: unknown) => unknown) => fn({ paymentAttempt: { updateMany: async () => ({ count: 0 }) }, messageCreditEntry: { findFirst: async () => null, create: async () => { throw p2002; } } }) },
    }) as MessageCreditsService;
    const { MESSAGE_CREDIT_BUNDLES } = await import("@sms/types");
    const b = MESSAGE_CREDIT_BUNDLES[0];
    await expect(
      svc.applyPurchase({ event: "charge.success", data: { reference: "CRD-1", amount: b.priceMinor, currency: "NGN", metadata: { schoolId: SCHOOL, bundleId: b.id } } } as never),
    ).resolves.toEqual({ ok: true });
  });

  it("a racing second REFUND for one failed send refunds nothing", async () => {
    const svc = Object.assign(Object.create(MessageCreditsService.prototype), {
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      privileged: { client: { messageCreditEntry: { findFirst: jest.fn().mockResolvedValueOnce({ id: "d", schoolId: SCHOOL, channel: "SMS" }).mockResolvedValueOnce(null) } } },
      db: { runAsTenant: async () => { throw p2002; } },
    }) as MessageCreditsService;
    await expect(svc.refundFailedSend("prov-1", "failed")).resolves.toEqual({ refunded: false });
  });

  it("anything else still throws", async () => {
    const svc = Object.assign(Object.create(MessageCreditsService.prototype), {
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      privileged: { client: { messageCreditEntry: { findFirst: jest.fn().mockResolvedValueOnce({ id: "d", schoolId: SCHOOL, channel: "SMS" }).mockResolvedValueOnce(null) } } },
      db: { runAsTenant: async () => { throw new Error("db down"); } },
    }) as MessageCreditsService;
    await expect(svc.refundFailedSend("prov-1", "failed")).rejects.toThrow(/db down/);
  });
});
