// =============================================================================
// What the platform holds for a school, told in the money it was paid in
// =============================================================================
// A card payment settles into the PLATFORM's account when the school had no
// settlement bank registered. The school's settlement card showed that debt as
// ONE number — `heldByPlatformMinor`, a `_sum` over every held payment whatever
// its invoice's currency — and the card printed it in the school's own
// currency. A school holding NGN 50,000 and USD 200 was told it was owed
// NGN 50,200 (5,000,000 kobo + 20,000 cents).
//
// The operator's view of the SAME balance was already per currency, with a
// comment calling the scalar "kobo added to cents". Classic sibling asymmetry:
// the careful half fixed, the other left. Both now read `fees/held-settlement.ts`.
// =============================================================================

import { PaymentGatewayService } from "../../src/fees/payment-gateway.service";
import type { Principal, TenantContext, TenantTx } from "../../src/integrity/integrity.foundation";
import { heldPaymentsQueryRaw, type HeldRow } from "../support/held-payments-double";

const bursar: Principal = { schoolId: "school-a", userId: "bursar", roles: ["bursar"], permissions: ["fee.manage"] };

function makeService(rows: HeldRow[]) {
  const raw = heldPaymentsQueryRaw(() => rows);
  const tx = {
    $queryRaw: raw.fn,
    school: { findFirst: jest.fn(async () => ({ paystackSubaccountCode: null, paymentFeeBearer: null })) },
    schoolSettlementAccount: { findFirst: jest.fn(async () => null) },
  } as unknown as TenantTx;
  const svc = Object.create(PaymentGatewayService.prototype) as PaymentGatewayService;
  Object.assign(svc, {
    region: { forSchool: async () => ({ country: "NG", currency: "NGN", timezone: "Africa/Lagos", locale: "en-NG" }) },
    platformFees: { effective: async () => ({ flatMinor: 0, basisPoints: 150, capMinor: 200_000 }) },
    paystack: { merchantCurrencies: async () => null },
    moneyControl: { pending: async () => null },
    db: { runAsTenant: <T,>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx) },
  });
  return svc;
}

describe("the school's settlement card", () => {
  it("states each currency held separately — never one figure across them", async () => {
    const svc = makeService([
      { id: "p1", amountMinor: 3_000_000, currency: "NGN" },
      { id: "p2", amountMinor: 2_000_000, currency: "NGN" },
      { id: "p3", amountMinor: 20_000, currency: "USD" },
    ]);
    const out = await svc.getSettlement(bursar);
    expect(out.held).toEqual([
      { currency: "NGN", amountMinor: 5_000_000, paymentCount: 2, sources: [{ source: "INVOICE_PAYMENT", count: 2, amountMinor: 5_000_000 }] },
      { currency: "USD", amountMinor: 20_000, paymentCount: 1, sources: [{ source: "INVOICE_PAYMENT", count: 1, amountMinor: 20_000 }] },
    ]);
    // The scalar is gone from the wire, not merely unused.
    expect(out).not.toHaveProperty("heldByPlatformMinor");
  });

  it("does not count money already released to the school", async () => {
    const svc = makeService([
      { id: "p1", amountMinor: 3_000_000, currency: "NGN", released: true },
      { id: "p2", amountMinor: 2_000_000, currency: "NGN" },
    ]);
    const out = await svc.getSettlement(bursar);
    expect(out.held).toEqual([{ currency: "NGN", amountMinor: 2_000_000, paymentCount: 1, sources: [{ source: "INVOICE_PAYMENT", count: 1, amountMinor: 2_000_000 }] }]);
  });

  it("is empty — no notice drawn — when nothing is held", async () => {
    const out = await makeService([]).getSettlement(bursar);
    expect(out.held).toEqual([]);
  });
});
