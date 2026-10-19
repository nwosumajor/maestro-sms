// =============================================================================
// One definition of "paid", and three places that could not express it
// =============================================================================
// `FeesService.paidMinor` has always stated the rule: POSTED payments MINUS
// POSTED refunds; PENDING_APPROVAL and REJECTED never count. Fifteen places
// hand-wrote that reduce — and three used a Prisma `_sum`, which cannot subtract
// a REFUND, so they approximated it two different ways and BOTH understate what
// a family owes:
//
//   where: { status: POSTED, kind: PAYMENT }   refunds EXCLUDED
//   where: { status: POSTED }                  refunds counted POSITIVE
//
// On an invoice of 500 paid 300 and refunded 100 the school is owed 300. The
// first shape says 200, the second says 100. Verified live: the CARD rail, which
// does the reduce properly, asked for exactly NGN 30,000 on a NGN 50,000 invoice
// paid 30,000 and refunded 10,000.
//
// Too LOW is the dangerous direction — it is the number a rail asks a parent
// for, and the number a leaver's transcript decision is taken on.
// =============================================================================

import { allocatePayment, netPaidByInvoice, netPaidMinor, netPaidOf } from "../../src/fees/net-paid";
import { receiptsFor } from "../support/receipts";
import { invoiceSequenceQueryRaw } from "../support/invoice-sequence";

const ROWS = [
  { amountMinor: 300, kind: "PAYMENT" },
  { amountMinor: 100, kind: "REFUND" },
];

describe("what an invoice has actually been paid", () => {
  it("subtracts a refund rather than excluding or adding it", () => {
    expect(netPaidOf(ROWS)).toBe(200);
    // The two shapes that were shipped, for contrast — on a 500 invoice they
    // leave the school short by the refund, and by twice it.
    const excluded = ROWS.filter((r) => r.kind === "PAYMENT").reduce((n, r) => n + r.amountMinor, 0);
    const addedPositive = ROWS.reduce((n, r) => n + r.amountMinor, 0);
    expect(500 - netPaidOf(ROWS)).toBe(300); // the truth
    expect(500 - excluded).toBe(200);
    expect(500 - addedPositive).toBe(100);
  });

  // FROM STAGE 5, "paid" is the sum of an invoice's ALLOCATIONS. The two
  // properties above still hold, by construction rather than by filter: a
  // refund's allocation is NEGATIVE (so the sum subtracts it), and only a
  // POSTED payment can have allocations at all — a deferred trigger refuses the
  // commit otherwise (payment-allocations.e2e-spec proves it on Postgres).

  it("sums the invoice's allocations — the sign is in the rows, no status to forget", async () => {
    let seen: Record<string, unknown> = {};
    const tx = {
      paymentAllocation: {
        aggregate: async (a: { where: Record<string, unknown> }) => {
          seen = a.where;
          return { _sum: { amountMinor: 300 - 100 } }; // a payment and a refund, signed
        },
      },
    };
    expect(await netPaidMinor(tx as never, "inv-1")).toBe(200);
    expect(seen).toEqual({ invoiceId: "inv-1" });
  });

  it("nets per invoice when pricing many at once, in ONE grouped query", async () => {
    let seen: Record<string, unknown> = {};
    const tx = {
      paymentAllocation: {
        groupBy: async (a: { by: string[]; where: Record<string, unknown> }) => {
          seen = a.where;
          expect(a.by).toEqual(["invoiceId"]);
          return [
            { invoiceId: "a", _sum: { amountMinor: 200 } },
            { invoiceId: "b", _sum: { amountMinor: 50 } },
          ];
        },
      },
    };
    const byInvoice = await netPaidByInvoice(tx as never, { invoice: { studentId: "s" } });
    expect(byInvoice.get("a")).toBe(200);
    expect(byInvoice.get("b")).toBe(50);
    expect(seen).toEqual({ invoice: { studentId: "s" } });
  });

  it("the writer applies a REFUND as a negative allocation, and a payment as a positive one", async () => {
    const written: Array<Record<string, unknown>> = [];
    const tx = {
      paymentAllocation: { createMany: async (a: { data: Array<Record<string, unknown>> }) => { written.push(...a.data); return { count: a.data.length }; } },
      get receipt() { return receiptsFor(this); },
      $queryRaw: invoiceSequenceQueryRaw(),
      school: { findFirst: async () => ({}) },
    };
    await allocatePayment(tx as never, { id: "p1", schoolId: "s", invoiceId: "inv", amountMinor: 300, kind: "PAYMENT" }, "u");
    await allocatePayment(tx as never, { id: "p2", schoolId: "s", invoiceId: "inv", amountMinor: 100, kind: "REFUND" }, "u");
    expect(written.map((w) => [w.paymentId, w.invoiceId, w.amountMinor])).toEqual([
      ["p1", "inv", 300],
      ["p2", "inv", -100],
    ]);
    // Stage 6a: the same writer issues the receipt — for the money RECEIVED,
    // from the school's RECEIPT sequence, and not for the refund.
    expect(receiptsFor(tx).issued.map((r) => [r.paymentId, r.number.replace(/\d{4}/, "YYYY")])).toEqual([["p1", "RCT-YYYY-000001"]]);
  });

  it("a refund alone leaves a NEGATIVE net, not a clamped zero", () => {
    // Clamping here would hide an over-refund from whoever has to reconcile it;
    // the callers clamp the OUTSTANDING, which is a different number.
    expect(netPaidOf([{ amountMinor: 100, kind: "REFUND" }])).toBe(-100);
  });
});
