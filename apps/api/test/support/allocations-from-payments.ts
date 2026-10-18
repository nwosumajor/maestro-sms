// =============================================================================
// A `paymentAllocation` double that models the CONTRACT (finance stage 5)
// =============================================================================
// From stage 5 an invoice's "paid" is the sum of its allocations, and a
// deferred trigger guarantees that every POSTED payment is allocated in full —
// so in any double that already answers `payment.findMany` for its fixtures,
// the allocations ARE those posted payments, signed (a REFUND negative). This
// derives them from the double's own payment rows, so a spec's arithmetic is
// exactly what it was, and records every allocation the code WRITES (in
// `created`) so a spec can assert the writer applied the money.
//
// Install as a lazy getter, so it reads the payments the double holds at the
// moment the code asks:  get paymentAllocation() { return allocationsFromPayments(this); }
// =============================================================================

type PaymentDouble = { payment: { findMany: (args: unknown) => Promise<Array<Record<string, unknown>>> } };
type Where = Record<string, unknown> | undefined;

const cache = new WeakMap<object, ReturnType<typeof build>>();

function build(tx: PaymentDouble) {
  const created: Array<Record<string, unknown>> = [];
  const rows = async (where: Where) => {
    const list = (await tx.payment.findMany({
      where: { ...(where ?? {}), status: "POSTED" },
      select: { invoiceId: true, amountMinor: true, kind: true, status: true },
    })) ?? [];
    const fallbackInvoice = typeof where?.invoiceId === "string" ? where.invoiceId : undefined;
    return list
      .filter((r) => r.status === undefined || r.status === "POSTED")
      .map((r) => ({
        invoiceId: (r.invoiceId as string | undefined) ?? fallbackInvoice ?? "?",
        amountMinor: (r.kind === "REFUND" ? -1 : 1) * Number(r.amountMinor ?? 0),
      }));
  };
  return {
    created,
    aggregate: jest.fn(async ({ where }: { where?: Where }) => ({
      _sum: { amountMinor: (await rows(where)).reduce((n, r) => n + r.amountMinor, 0) },
    })),
    groupBy: jest.fn(async ({ where }: { where?: Where }) => {
      const by = new Map<string, number>();
      for (const r of await rows(where)) by.set(r.invoiceId, (by.get(r.invoiceId) ?? 0) + r.amountMinor);
      return [...by].map(([invoiceId, amountMinor]) => ({ invoiceId, _sum: { amountMinor } }));
    }),
    createMany: jest.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
      created.push(...data);
      return { count: data.length };
    }),
  };
}

export function allocationsFromPayments(tx: unknown): ReturnType<typeof build> {
  const key = tx as object;
  let d = cache.get(key);
  if (!d) {
    d = build(tx as PaymentDouble);
    cache.set(key, d);
  }
  return d;
}

/**
 * An INVOICE row as a double returns it, with the `allocations` a real read
 * now includes — derived from the row's own `payments` (POSTED, signed), the
 * same contract as above. A row without payments gets none.
 */
export function withAllocations<T extends Record<string, unknown> | null | undefined>(row: T): T {
  if (!row || (row as Record<string, unknown>).allocations !== undefined) return row;
  const payments = ((row as Record<string, unknown>).payments as Array<Record<string, unknown>> | undefined) ?? [];
  return {
    ...row,
    allocations: payments
      .filter((p) => p.status === undefined || p.status === "POSTED")
      .map((p) => ({ amountMinor: (p.kind === "REFUND" ? -1 : 1) * Number(p.amountMinor ?? 0) })),
  } as T;
}
