// =============================================================================
// A `receipt` double that models the CONTRACT (finance stage 6a)
// =============================================================================
// From stage 6a, `allocatePayment` — the writer every posting goes through —
// issues a receipt for money RECEIVED, once per payment. A tx double with no
// `receipt` model fails there in a way that reads as a code fault (the fixture
// trap this repo keeps recording). This models the contract instead of
// answering null to everything: an issued receipt is found again for the same
// payment (so re-entering the writer issues nothing new), and every receipt the
// code WRITES is recorded in `issued`, so a spec can assert one was issued.
//
// Install as a lazy getter:  get receipt() { return receiptsFor(this); }
// Issuing also reserves a number, so the double needs `$queryRaw` from
// `invoice-sequence.ts` and a `school.findFirst`.
// =============================================================================

type Row = { id: string; paymentId: string; number: string; status: string; verificationCode: string };
type Where = { paymentId?: string; status?: string; verificationCode?: string };

const cache = new WeakMap<object, ReturnType<typeof build>>();

function build() {
  const issued: Row[] = [];
  const match = (w: Where = {}) => (r: Row) =>
    (w.paymentId === undefined || r.paymentId === w.paymentId) &&
    (w.status === undefined || r.status === w.status) &&
    (w.verificationCode === undefined || r.verificationCode === w.verificationCode);
  return {
    issued,
    findFirst: jest.fn(async ({ where }: { where?: Where } = {}) => issued.find(match(where)) ?? null),
    findMany: jest.fn(async ({ where }: { where?: Where } = {}) => issued.filter(match(where))),
    create: jest.fn(async ({ data }: { data: Omit<Row, "id" | "status"> & { status?: string } }) => {
      const row: Row = { id: `receipt-${issued.length + 1}`, status: "ISSUED", ...data };
      issued.push(row);
      return row;
    }),
  };
}

export function receiptsFor(tx: unknown): ReturnType<typeof build> {
  const key = tx as object;
  let d = cache.get(key);
  if (!d) {
    d = build();
    cache.set(key, d);
  }
  return d;
}
