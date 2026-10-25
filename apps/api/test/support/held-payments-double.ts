// A `$queryRaw` double for `src/fees/held-settlement.ts`.
//
// The held-settlement read is raw SQL (its flags are literals, so the planner
// can prove the partial index). A double must model the CONTRACT, not the
// signature: it reads the predicate it was SENT, so a service that stopped
// excluding released payments, or stopped reading the currency off the
// invoice, gets the wrong rows back and its test fails.

export type HeldRow = {
  id: string;
  amountMinor: number;
  currency: string;
  released?: boolean;
  /** A held RECEIPT (prepayment, transfer to credit, form fee) rather than a
   *  bill payment — read from `platform_held_receipt`, not `payment`. */
  receipt?: "PREPAYMENT" | "TRANSFER_TO_CREDIT" | "ADMISSION_FORM_FEE";
};

/** Flatten a tagged-template call (with nested Prisma.Sql fragments) to its text. */
export function sqlText(strings: readonly string[], values: unknown[]): string {
  const parts: string[] = [];
  const walk = (st: readonly string[], vs: unknown[]) =>
    st.forEach((piece, k) => {
      parts.push(piece);
      if (k >= vs.length) return;
      const v = vs[k] as { strings?: string[]; values?: unknown[] };
      if (v && Array.isArray(v.strings)) walk(v.strings, v.values ?? []);
      else parts.push("?");
    });
  walk(strings, values);
  return parts.join("");
}

/** `rows()` is read on every call, so a release that discharges rows is seen by the next read. */
export function heldPaymentsQueryRaw(rows: () => HeldRow[]) {
  const seen: string[] = [];
  const fn = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = sqlText(strings, values);
    seen.push(text);
    const readsPayments = /FROM payment p/.test(text);
    const readsReceipts = /FROM platform_held_receipt r/.test(text);
    if (!readsPayments && !readsReceipts) throw new Error(`held-payments double: unexpected SQL\n${text}`);
    // Each half must state its own unreleased predicate — p.… and r.….
    const paymentsUnreleased = /p\."platformReleaseId" IS NULL/.test(text);
    const receiptsUnreleased = /r\."platformReleaseId" IS NULL/.test(text);
    // Without the invoice join a payment has no currency to report — the column
    // the whole per-currency answer depends on. A receipt carries its own.
    const invoiceJoined = /JOIN invoice i ON i\.id = p\."invoiceId"/.test(text);
    const payments = readsPayments ? rows().filter((r) => !r.receipt && (!paymentsUnreleased || !r.released)) : [];
    const receipts = readsReceipts ? rows().filter((r) => r.receipt && (!receiptsUnreleased || !r.released)) : [];
    if (/GROUP BY currency, source/.test(text)) {
      const by = new Map<string, { currency: string; source: string; amountMinor: number; n: number }>();
      const add = (currency: string | null, source: string, amountMinor: number) => {
        if (!currency) return;
        const k = `${currency}|${source}`;
        const e = by.get(k) ?? { currency, source, amountMinor: 0, n: 0 };
        e.amountMinor += amountMinor;
        e.n += 1;
        by.set(k, e);
      };
      for (const r of payments) add(invoiceJoined ? r.currency : null, "INVOICE_PAYMENT", r.amountMinor);
      for (const r of receipts) add(r.currency, r.receipt!, r.amountMinor);
      return [...by.values()].sort((a, b) => a.currency.localeCompare(b.currency) || a.source.localeCompare(b.source));
    }
    if (readsPayments) return payments.map((r) => ({ id: r.id, amountMinor: r.amountMinor, currency: invoiceJoined ? r.currency : null }));
    return receipts.map((r) => ({ id: r.id, amountMinor: r.amountMinor, currency: r.currency }));
  });
  return { fn, seen };
}
