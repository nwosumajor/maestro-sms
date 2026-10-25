// =============================================================================
// A webhook's signature vouches for the GATEWAY, not for the metadata
// =============================================================================
// Security finding F3 (Claude Security scan 2026-10-14, HIGH). Paystack's PUBLIC
// key opens a checkout from any browser with any metadata. The webhook is then
// genuinely signed — and its metadata is whatever the payer wrote. The invoice
// handler credited `metadata.invoiceAmountMinor`, to `metadata.invoiceId` at
// `metadata.schoolId`, and nothing compared the credit with the charge: a
// NGN 100 charge declaring 5,000,000 was credited fifty thousand naira.
//
// Two layers, both required:
//   1. settlement NEVER credits more than was charged (every rail at once);
//   2. a Paystack checkout we open carries a SEAL over its own facts, and only
//      a seal that verifies against the event's reference, amount and currency
//      is settled — webhook, verify-on-return and the reconciliation sweep.
// Siblings: the admission form fee (a NGN 1 charge marked it paid) and the
// dispute tenant (resolved from metadata.schoolId).
// =============================================================================

process.env.AUTH_SECRET = "current-secret-for-seal-spec-0123456789abcdef";

import { admissionFormSealFields, checkoutSealValid, invoiceSealFields, sealCheckout, verifiedInvoiceCharge } from "../../src/payments/checkout-seal";
import { creditFitsCharge, InvoiceSettlementService } from "../../src/fees/settlement.service";
import { PaymentGatewayService } from "../../src/fees/payment-gateway.service";
import { AdmissionsService } from "../../src/admissions/admissions.service";
import { DisputesService } from "../../src/fees/disputes.service";

const SCHOOL = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";
const quiet = () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn() });

function sealedMeta(over: Partial<{ reference: string; invoiceAmountMinor: number; chargedMinor: number; currency: string; schoolId: string; platformFeeMinor: number }> = {}) {
  const f = {
    reference: "PAY-aaaa-1",
    invoiceId: "inv-1",
    schoolId: SCHOOL,
    payerId: "parent-1",
    invoiceAmountMinor: 5_000_000,
    platformFeeMinor: 0,
    chargedMinor: 5_000_000,
    currency: "NGN",
    ...over,
  };
  return {
    kind: "invoice",
    invoiceId: f.invoiceId,
    schoolId: f.schoolId,
    payerId: f.payerId,
    invoiceAmountMinor: f.invoiceAmountMinor,
    platformFeeMinor: f.platformFeeMinor,
    seal: sealCheckout(invoiceSealFields(f)),
  };
}

describe("layer 1 — a credit never exceeds the charge", () => {
  it.each([
    [{ creditMinor: 5_000_000, chargedMinor: 100 }, false],
    [{ creditMinor: 100, chargedMinor: 100 }, true],
    [{ creditMinor: 100, chargedMinor: 150, platformFeeMinor: 50 }, true],
    [{ creditMinor: Number.NaN, chargedMinor: 100 }, false],
    [{ creditMinor: 10.5, chargedMinor: 100 }, false],
    [{ creditMinor: 0, chargedMinor: 100 }, false],
    [{ creditMinor: 100, chargedMinor: 100, platformFeeMinor: -1 }, false],
    [{ creditMinor: 100, chargedMinor: 100, platformFeeMinor: 101 }, false],
    [{ creditMinor: "5000000" as unknown as number, chargedMinor: 9_000_000 }, false],
  ])("%j -> %s", (input, ok) => {
    expect(creditFitsCharge(input)).toBe(ok);
  });

  it("settlement refuses BEFORE touching the ledger, on every rail", async () => {
    const svc = Object.create(InvoiceSettlementService.prototype) as InvoiceSettlementService;
    const runAsTenant = jest.fn();
    const enqueue = jest.fn();
    Object.assign(svc, {
      logger: quiet(),
      db: { runAsTenant, runAsTenantReadOnly: jest.fn(async () => [{ userId: "bursar" }]) },
      notifications: { enqueue },
      schoolStatus: { isActive: jest.fn(async () => true) },
    });
    const out = await svc.applyOnlinePayment({
      schoolId: SCHOOL, invoiceId: "inv-1", creditMinor: 5_000_000, chargedMinor: 100,
      currency: "NGN", reference: "PAY-forged", note: "x",
    });
    expect(out).toBe("amount_exceeds_charge");
    expect(runAsTenant).not.toHaveBeenCalled();
    // Finance is TOLD — money reached a gateway and is not on the ledger.
    expect(enqueue).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ recipientId: "bursar" }));
  });
});

describe("layer 2 — the seal", () => {
  it("binds every fact: changing any one breaks it", () => {
    const f = invoiceSealFields({ reference: "R", invoiceId: "I", schoolId: SCHOOL, payerId: "P", invoiceAmountMinor: 10, platformFeeMinor: 0, chargedMinor: 10, currency: "NGN" });
    const seal = sealCheckout(f);
    expect(checkoutSealValid(seal, f)).toBe(true);
    for (const k of Object.keys(f)) {
      expect(checkoutSealValid(seal, { ...f, [k]: `${String(f[k])}x` })).toBe(false);
    }
  });

  it("refuses a malformed or short seal without throwing", () => {
    const f = { a: 1 };
    expect(checkoutSealValid(undefined, f)).toBe(false);
    expect(checkoutSealValid("v1.short", f)).toBe(false);
    expect(checkoutSealValid("nonsense", f)).toBe(false);
    expect(checkoutSealValid(12345, f)).toBe(false);
  });

  it("still verifies a seal made before an AUTH_SECRET rotation", () => {
    const f = { a: 1 };
    const old = sealCheckout(f);
    const prev = process.env.AUTH_SECRET;
    process.env.AUTH_SECRET_PREVIOUS = prev;
    process.env.AUTH_SECRET = "rotated-secret-for-seal-spec-abcdef0123456789";
    try {
      expect(checkoutSealValid(old, f)).toBe(true);
      delete process.env.AUTH_SECRET_PREVIOUS;
      expect(checkoutSealValid(old, f)).toBe(false);
    } finally {
      process.env.AUTH_SECRET = prev;
      delete process.env.AUTH_SECRET_PREVIOUS;
    }
  });

  it("a real seal REPLAYED on a cheaper charge, or another reference, is refused", () => {
    const meta = sealedMeta();
    expect(verifiedInvoiceCharge(meta, { reference: "PAY-aaaa-1", amountMinor: 5_000_000, currency: "NGN" })).not.toBeNull();
    expect(verifiedInvoiceCharge(meta, { reference: "PAY-aaaa-1", amountMinor: 100, currency: "NGN" })).toBeNull();
    expect(verifiedInvoiceCharge(meta, { reference: "PAY-other", amountMinor: 5_000_000, currency: "NGN" })).toBeNull();
    expect(verifiedInvoiceCharge(meta, { reference: "PAY-aaaa-1", amountMinor: 5_000_000, currency: "GHS" })).toBeNull();
    expect(verifiedInvoiceCharge({ ...meta, schoolId: OTHER }, { reference: "PAY-aaaa-1", amountMinor: 5_000_000, currency: "NGN" })).toBeNull();
  });
});

describe("the Paystack webhook settles only a charge WE opened", () => {
  function gateway(event: unknown) {
    const svc = Object.create(PaymentGatewayService.prototype) as PaymentGatewayService;
    const applyOnlinePayment = jest.fn(async () => "posted");
    Object.assign(svc, {
      logger: quiet(),
      paystack: { verify: () => event },
      // The inbox records, claims and then runs the dispatch (stage 4).
      gatewayEvents: { record: jest.fn(), process: jest.fn((_e: unknown, dispatch: () => Promise<unknown>) => dispatch()) },
      settlement: { applyOnlinePayment },
    });
    return { svc, applyOnlinePayment };
  }
  const evt = (metadata: unknown, amount: number, reference = "PAY-aaaa-1") => ({
    event: "charge.success",
    data: { reference, amount, currency: "NGN", metadata },
  });

  it("posts NOTHING for the forged NGN 100 charge declaring 5,000,000", async () => {
    const { svc, applyOnlinePayment } = gateway(
      evt({ kind: "invoice", invoiceId: "inv-1", schoolId: SCHOOL, invoiceAmountMinor: 5_000_000 }, 100, "PAY-forged"),
    );
    await expect(svc.handleWebhook(Buffer.from("{}"), "sig")).resolves.toEqual({ ok: true });
    expect(applyOnlinePayment).not.toHaveBeenCalled();
  });

  it("posts NOTHING when a sealed metadata is tampered (credit raised)", async () => {
    const meta = { ...sealedMeta({ invoiceAmountMinor: 100, chargedMinor: 100 }), invoiceAmountMinor: 5_000_000 };
    const { svc, applyOnlinePayment } = gateway(evt(meta, 100));
    await svc.handleWebhook(Buffer.from("{}"), "sig");
    expect(applyOnlinePayment).not.toHaveBeenCalled();
  });

  it("settles a sealed charge with the SEALED credit, school and payer", async () => {
    const meta = sealedMeta({ invoiceAmountMinor: 5_000_000, platformFeeMinor: 50_000, chargedMinor: 5_050_000 });
    const { svc, applyOnlinePayment } = gateway(evt(meta, 5_050_000));
    await svc.handleWebhook(Buffer.from("{}"), "sig");
    expect(applyOnlinePayment).toHaveBeenCalledWith(
      expect.objectContaining({
        schoolId: SCHOOL, invoiceId: "inv-1", creditMinor: 5_000_000, chargedMinor: 5_050_000,
        platformFeeMinor: 50_000, payerId: "parent-1", reference: "PAY-aaaa-1",
      }),
    );
  });

  it("verify-on-return refuses an unsealed charge too", async () => {
    const svc = Object.create(PaymentGatewayService.prototype) as PaymentGatewayService;
    const applyOnlinePayment = jest.fn();
    Object.assign(svc, {
      logger: quiet(),
      db: { runAsTenant: jest.fn(async () => "NGN") },
      paystack: {
        isConfigured: () => true,
        verifyTransaction: jest.fn(async () => ({
          status: "success", amountMinor: 100, currency: "NGN",
          metadata: { kind: "invoice", invoiceId: "inv-1", schoolId: SCHOOL, invoiceAmountMinor: 5_000_000 },
        })),
      },
      settlement: { applyOnlinePayment },
    });
    const p = { schoolId: SCHOOL, userId: "parent-1", roles: ["parent"], permissions: [] };
    await expect(svc.confirmInvoicePayment(p, "inv-1", "PAY-forged")).resolves.toEqual({ status: "not_settled" });
    expect(applyOnlinePayment).not.toHaveBeenCalled();
  });
});

describe("sibling: the admission form fee", () => {
  function admissions() {
    const svc = Object.create(AdmissionsService.prototype) as AdmissionsService;
    const updateMany = jest.fn();
    Object.assign(svc, {
      logger: quiet(),
      region: { forSchool: async () => ({ currency: "NGN" }) },
      // A school with its own bank: a form fee it takes is its own, nothing is held.
      db: {
        runAsTenant: jest.fn(async (_c: unknown, fn: (t: unknown) => unknown) =>
          fn({
            admissionApplication: { updateMany },
            paymentAttempt: { updateMany: jest.fn(async () => ({ count: 0 })), findFirst: jest.fn(async () => ({ splitTo: "ACCT_school" })) },
            school: { findFirst: jest.fn(async () => ({ paystackSubaccountCode: "ACCT_school" })) },
            platformHeldReceipt: { createMany: jest.fn(async () => ({ count: 0 })) },
          }),
        ),
      },
    });
    return { svc, updateMany };
  }

  it("a NGN 1 charge with hand-written metadata does not mark the fee paid", async () => {
    const { svc, updateMany } = admissions();
    await svc.applyFormFeePayment({
      event: "charge.success",
      data: { reference: "ADM-x", amount: 100, currency: "NGN", metadata: { kind: "admission_form", applicationId: "app-1", schoolId: SCHOOL } },
    } as never);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("a sealed charge for the full fee does", async () => {
    const seal = sealCheckout(admissionFormSealFields({ reference: "ADM-x", applicationId: "app-1", schoolId: SCHOOL, chargedMinor: 500_000, currency: "NGN" }));
    const { svc, updateMany } = admissions();
    await svc.applyFormFeePayment({
      event: "charge.success",
      data: { reference: "ADM-x", amount: 500_000, currency: "NGN", metadata: { kind: "admission_form", applicationId: "app-1", schoolId: SCHOOL, seal } },
    } as never);
    expect(updateMany).toHaveBeenCalled();
  });
});

describe("sibling: a dispute is filed against the school OUR records name", () => {
  function disputes(ledger: { payment?: string; subscription?: string } = {}) {
    const svc = Object.create(DisputesService.prototype) as DisputesService;
    const none = { findFirst: jest.fn(async () => null) };
    Object.assign(svc, {
      privileged: {
        client: {
          payment: { findFirst: jest.fn(async () => (ledger.payment ? { schoolId: ledger.payment } : null)) },
          platformSubscriptionPayment: { findFirst: jest.fn(async () => (ledger.subscription ? { schoolId: ledger.subscription } : null)) },
          studentCreditEntry: none,
          messageCreditEntry: none,
          admissionApplication: none,
        },
      },
    });
    const resolve = (meta: Record<string, unknown> | null, ref: string, charge?: { amount?: number; currency?: string }) =>
      (svc as unknown as {
        resolvePaystackSchoolId(m: unknown, r: string, c?: unknown): Promise<{ schoolId: string; kind: string } | null>;
      }).resolvePaystackSchoolId(meta, ref, charge);
    return { resolve };
  }

  it("ignores metadata.schoolId when the ledger says otherwise", async () => {
    const { resolve } = disputes({ payment: SCHOOL });
    await expect(resolve({ schoolId: OTHER }, "PAY-1")).resolves.toEqual({ schoolId: SCHOOL, kind: "invoice" });
  });

  it("drops a dispute on a charge we never recorded and never sealed", async () => {
    const { resolve } = disputes();
    await expect(resolve({ schoolId: OTHER, kind: "invoice" }, "PAY-forged", { amount: 100, currency: "NGN" })).resolves.toBeNull();
  });

  it("accepts a SEALED charge that never reached a ledger (e.g. settlement refused it)", async () => {
    const { resolve } = disputes();
    await expect(resolve(sealedMeta(), "PAY-aaaa-1", { amount: 5_000_000, currency: "NGN" })).resolves.toEqual({ schoolId: SCHOOL, kind: "invoice" });
  });

  it("knows a subscription charge from the subscription ledger, not from metadata.kind", async () => {
    const { resolve } = disputes({ subscription: SCHOOL });
    await expect(resolve({ kind: "invoice" }, "SUB-1")).resolves.toEqual({ schoolId: SCHOOL, kind: "subscription" });
  });
});
