// =============================================================================
// 901 payments awaiting a second signature, 200 visible, the oldest gone
// =============================================================================
// `listPendingPayments` is the maker-checker approver queue. A payment lands
// here when it is at or above the school's threshold, and ALL refunds do — and
// while it sits here it has NOT moved the invoice balance. The family has paid;
// the invoice still shows what they owe.
//
// It read `createdAt DESC, take: 200` with no count, under a docstring saying
// "ALL PENDING_APPROVAL payments in the tenant".
//
// Measured live on a five-year backlog of 901 pending payments:
//
//     pending in the DB   901, oldest 2021-10-09
//     returned            200
//     covered             2023-09-10 onward
//     money visible       53,630,000 of 242,370,000 minor units  (78% unseen)
//     said there was more nothing
//
// Newest-first on a queue hides exactly what a queue exists to surface: a
// pending row is pending BECAUSE nobody has dealt with it, so the backlog is
// bounded by what the school never got round to approving, and that grows. The
// families at the far end paid years ago.
//
// THE SIZE OF THIS QUEUE IS NOT HYPOTHETICAL. `effectivePaymentApprovalThreshold
// Minor` returns 0 for any school whose currency is not the platform's and which
// has not set a figure — the documented fail-safe where an unset control
// tightens. For those schools EVERY fee payment requires a second signature.
//
// A queue is worked OLDEST FIRST, which also makes the cap benign: what falls
// off the end is the most recent arrival, not the longest wait.
// =============================================================================

import { FeesService } from "../../src/fees/fees.service";
import type { Principal, TenantContext, TenantTx } from "../../src/integrity/integrity.foundation";

const approver: Principal = {
  schoolId: "A", userId: "head", roles: ["principal"],
  permissions: ["fee.approve", "fee.manage"],
};

/** Five years of unapproved payments, oldest first in index order. */
const PENDING = Array.from({ length: 901 }, (_, i) => ({
  id: `pay-${String(i).padStart(4, "0")}`,
  schoolId: "A",
  invoiceId: `inv-${i % 50}`,
  amountMinor: 250_000 + (i % 40) * 1_000,
  method: "CASH",
  reference: null,
  note: null,
  kind: "PAYMENT",
  status: "PENDING_APPROVAL",
  recordedById: "bursar",
  approvedById: null,
  paidAt: new Date(Date.now() - (901 - i) * 86_400_000),
  createdAt: new Date(Date.now() - (901 - i) * 86_400_000),
}));
/** Already-approved rows, which must never appear in the queue or its total. */
const POSTED = Array.from({ length: 300 }, (_, i) => ({
  ...PENDING[0], id: `posted-${i}`, status: "POSTED",
}));

/** Flatten a tagged-template call (with nested Prisma.Sql fragments) to text + params. */
function flatten(strings: readonly string[], values: unknown[]) {
  const parts: string[] = [];
  const params: unknown[] = [];
  const walk = (st: readonly string[], vs: unknown[]) =>
    st.forEach((piece, k) => {
      parts.push(piece);
      if (k >= vs.length) return;
      const v = vs[k] as { strings?: string[]; values?: unknown[] };
      if (v && Array.isArray(v.strings)) walk(v.strings, v.values ?? []);
      else { params.push(v); parts.push("?"); }
    });
  walk(strings, values);
  return { text: parts.join(""), params };
}

function makeService(rows = [...PENDING, ...POSTED]) {
  const sqlSeen: string[] = [];
  const tx = {
    // The queue is RAW SQL now (the status as a literal, so the planner can use
    // the partial index). The double models what that SQL MEANS — the status
    // it names, its order, LIMIT and OFFSET — and ignores none of them, or it
    // would pass against a service that stopped filtering.
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const { text, params } = flatten(strings, values);
      sqlSeen.push(text);
      const status = /status = '([A-Z_]+)'/.exec(text)?.[1];
      const matched = rows.filter((r) => r.status === status);
      if (/count\(\*\)/i.test(text)) return [{ n: matched.length }];
      const ordered = /ORDER BY "createdAt", id/.test(text)
        ? [...matched].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
        : [...matched].reverse();
      const [limit, offset] = params as number[];
      return ordered.slice(offset ?? 0, (offset ?? 0) + (limit ?? ordered.length)).map((r) => ({ id: r.id }));
    }),
    payment: {
      // Hydrates the page BY ID, in whatever order the database likes — the
      // service must restore the queue's order itself.
      findMany: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        rows
          .filter((r) => where.id.in.includes(r.id))
          .reverse()
          .map((r) => ({
            ...r,
            // The queue reads each payment's INVOICE for its currency and
            // reference (a payment has no currency of its own).
            invoice: { currency: "NGN", reference: `INV-${r.invoiceId}` },
            allocationRequest: null,
          })),
      ),
    },
    // Proof of payment per queued payment (6c): this fixture's payments carry
    // none, so the grouped count is honestly empty — and it is asked only for
    // the page's own ids.
    paymentEvidence: {
      groupBy: jest.fn(async ({ where }: { where: { paymentId: { in: string[] } } }) => {
        expect(where.paymentId.in.length).toBeLessThanOrEqual(200);
        return [];
      }),
    },
  } as unknown as TenantTx;

  const svc = Object.create(FeesService.prototype) as FeesService;
  Object.assign(svc, {
    db: {
      runAsTenant: <T,>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx),
      runAsTenantReadOnly: <T,>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx),
    },
  });
  return { svc, tx, sqlSeen };
}

describe("the approver queue is worked from the front", () => {
  it("SAYS how much money is waiting, not how much fits the page", async () => {
    const { svc } = makeService();
    const r = await svc.listPendingPayments(approver);
    expect(r.items.length).toBeLessThan(901);
    expect(r.total).toBe(901);
    expect(r.shown).toBe(r.items.length);
  });

  it("shows the payments that have waited LONGEST first", async () => {
    // The property, not a date: page one is the front of the queue. Newest-first
    // is what buried the families who paid years ago.
    const { svc } = makeService();
    const r = await svc.listPendingPayments(approver);
    const ts = r.items.map((p) => new Date(p.createdAt).getTime());
    expect([...ts].sort((a, b) => a - b)).toEqual(ts);
    expect(ts[0]).toBe(PENDING[0].createdAt.getTime());
  });

  it("counts ONLY what is awaiting approval — never the approved rows", async () => {
    // A total that swept in POSTED payments would overstate the backlog and
    // send an approver looking for work that is already done.
    const { svc } = makeService();
    const r = await svc.listPendingPayments(approver);
    expect(r.total).toBe(901);
    // No already-approved row reaches the queue: the double holds 300 POSTED
    // payments and none of their ids may appear.
    expect(r.items.every((p) => !p.id.startsWith("posted-"))).toBe(true);
  });

  it("reaches the whole backlog by page, without repeating one", async () => {
    const { svc } = makeService();
    const seen = new Set<string>();
    for (let page = 1; page <= 5; page += 1) {
      const r = await svc.listPendingPayments(approver, { page });
      for (const p of r.items) seen.add(p.id);
    }
    expect(seen.size).toBe(901);
  });

  it("counts in the DATABASE, over the page's own predicate", async () => {
    const { svc, sqlSeen } = makeService();
    await svc.listPendingPayments(approver);
    const count = sqlSeen.find((t) => /count\(\*\)/i.test(t));
    const page = sqlSeen.find((t) => /ORDER BY/.test(t));
    expect(count).toBeDefined();
    // The SAME predicate, as a LITERAL — the partial index's predicate. A bound
    // parameter would compile, pass every other test here, and read every
    // payment the school ever took.
    const pred = (t: string) => t.slice(t.indexOf("FROM payment"), t.indexOf("'PENDING_APPROVAL'") + 18);
    expect(pred(count!)).toBe("FROM payment WHERE status = 'PENDING_APPROVAL'");
    expect(pred(page!)).toBe(pred(count!));
  });

  it("a school with nothing waiting is unchanged", async () => {
    const { svc } = makeService(POSTED);
    const r = await svc.listPendingPayments(approver);
    expect(r.total).toBe(0);
    expect(r.items).toEqual([]);
  });
});
