// =============================================================================
// A checkout that moved forward BETWEEN two reads (payment attempts, stage 4)
// =============================================================================
// Two clicks on Pay are serialised by an advisory lock, and the second then
// asked two questions in two statements:
//     1. is there a LIVE checkout to hand back?        (status PENDING + URL)
//     2. is one still being OPENED?                    (status CREATED)
// READ COMMITTED gives each statement its own snapshot. The first click,
// already committed as CREATED, finishes asking the provider and moves to
// PENDING in its own transaction — and if that lands BETWEEN the two reads,
// the second click sees it in neither: not PENDING at read 1, not CREATED at
// read 2. It then opened a SECOND attempt and asked the provider again: two
// live checkouts for one bill, the exact double payment stage 4 exists to stop.
//
// Found as a single `toHaveBeenCalledTimes(1)` failure in a full test:db run,
// never in 8 isolated runs — the window is a few milliseconds and needs load.
// This double makes the interleaving DETERMINISTIC: the attempt moves forward
// right after whichever attempt-read comes first.
//
// The fix asks about the EARLIER state first. An attempt only moves forward
// (CREATED -> PENDING), so if read 1 misses CREATED because it has just become
// PENDING, read 2 sees it as PENDING and hands it back.
// =============================================================================

import { PaymentGatewayService } from "../../src/fees/payment-gateway.service";

type Row = Record<string, unknown> & { status: string };

/** `flipAfterRead`: the first click's attempt moves CREATED -> PENDING right after
 *  this many attempt-reads by the second click (0 = before any of them). */
function harness(flipAfterRead: number) {
  const first: Row = {
    id: "att-1", reference: "PAY-1", invoiceId: "inv", payerId: "parent", provider: "PAYSTACK",
    currency: "NGN", invoiceAmountMinor: 50_000, chargedMinor: 50_000, platformFeeMinor: 0,
    status: "CREATED", authorizationUrl: null, expiresAt: null, createdAt: new Date(),
  };
  const rows: Row[] = [first];
  let reads = 0;
  const flip = () => Object.assign(first, { status: "PENDING", authorizationUrl: "https://checkout/one", expiresAt: new Date(Date.now() + 60_000) });
  const created: Row[] = [];
  const match = (r: Row, w: Record<string, unknown>) =>
    Object.entries(w).every(([k, v]) => {
      if (v && typeof v === "object" && !(v instanceof Date)) {
        const o = v as { gt?: Date; not?: unknown };
        if ("gt" in o) return r[k] instanceof Date && (r[k] as Date) > (o.gt as Date);
        if ("not" in o) return r[k] !== o.not;
        // An array column (stage 8b's spreadInvoiceIds): a row that predates it
        // is a one-bill attempt, i.e. the empty list.
        if ("equals" in o) return JSON.stringify(r[k] ?? []) === JSON.stringify(o.equals);
        return false;
      }
      return r[k] === v;
    });
  const tx = {
    $executeRaw: jest.fn(async () => 1),
    paymentAttempt: {
      findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
        if (flipAfterRead === 0 && reads === 0) flip();
        const hit = rows.find((r) => match(r, where)) ?? null;
        reads += 1;
        // The first click's own transaction lands NOW — between this read and
        // the next: it got its URL and moved to PENDING.
        if (reads === flipAfterRead) flip();
        return hit ? { ...hit } : null;
      }),
      create: jest.fn(async ({ data }: { data: Row }) => {
        const row = { ...data, id: "att-2", status: "CREATED" };
        created.push(row);
        rows.push(row);
        return { id: row.id };
      }),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
  };
  const db = { runAsTenant: async (_c: unknown, fn: (t: typeof tx) => Promise<unknown>) => fn(tx) };
  const audit = { record: jest.fn(async () => undefined) };
  // Only the database and the audit log are reached on this path; the rest of
  // the gateway's collaborators are never touched.
  const Ctor = PaymentGatewayService as unknown as new (...args: unknown[]) => PaymentGatewayService;
  const svc = new Ctor(db, audit);
  return { svc, created };
}

const secondClick = (svc: PaymentGatewayService, open: () => Promise<{ authorizationUrl: string }>) =>
  (svc as unknown as {
    withAttempt: (p: unknown, a: unknown, o: typeof open) => Promise<{ authorizationUrl: string; reused: boolean }>;
  }).withAttempt(
    { schoolId: "s", userId: "parent", roles: ["parent"], permissions: [] },
    { invoiceId: "inv", provider: "PAYSTACK", currency: "NGN", balance: 50_000, chargedMinor: 50_000, feeMinor: 0, reference: "PAY-2" },
    open,
  );

describe("two clicks, and the first checkout moves forward around the second's reads", () => {
  it("moving BETWEEN the two reads: refused or handed back — never a second checkout", async () => {
    const { svc, created } = harness(1);
    const open = jest.fn(async () => ({ authorizationUrl: "https://checkout/two" }));
    const out = await secondClick(svc, open).then(
      (r) => ({ handedBack: r }),
      (e: { status?: number }) => ({ refused: e.status }),
    );
    expect(open).not.toHaveBeenCalled(); // the provider is asked ONCE in total — by the first click
    expect(created).toEqual([]); // no second attempt
    expect(out).toEqual(
      "refused" in out ? { refused: 409 } : { handedBack: expect.objectContaining({ authorizationUrl: "https://checkout/one", reused: true }) },
    );
  });

  it("moved BEFORE both reads: the live checkout is handed back", async () => {
    const { svc, created } = harness(0);
    const open = jest.fn(async () => ({ authorizationUrl: "https://checkout/two" }));
    await expect(secondClick(svc, open)).resolves.toMatchObject({ authorizationUrl: "https://checkout/one", reused: true });
    expect(open).not.toHaveBeenCalled();
    expect(created).toEqual([]);
  });

  it("still CREATED at both reads: refused with 409", async () => {
    const { svc, created } = harness(99);
    const open = jest.fn(async () => ({ authorizationUrl: "https://checkout/two" }));
    await expect(secondClick(svc, open)).rejects.toMatchObject({ status: 409 });
    expect(open).not.toHaveBeenCalled();
    expect(created).toEqual([]);
  });
});
