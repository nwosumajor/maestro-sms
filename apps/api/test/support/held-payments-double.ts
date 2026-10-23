// A `$queryRaw` double for `src/fees/held-settlement.ts`.
//
// The held-settlement read is raw SQL (its flags are literals, so the planner
// can prove the partial index). A double must model the CONTRACT, not the
// signature: it reads the predicate it was SENT, so a service that stopped
// excluding released payments, or stopped reading the currency off the
// invoice, gets the wrong rows back and its test fails.

export type HeldRow = { id: string; amountMinor: number; currency: string; released?: boolean };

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
    if (!/FROM payment p/.test(text)) throw new Error(`held-payments double: unexpected SQL\n${text}`);
    const unreleasedOnly = /"platformReleaseId" IS NULL/.test(text);
    // Without the invoice join there is no currency to report — the column the
    // whole per-currency answer depends on.
    const currencyOf = (r: HeldRow) => (/JOIN invoice i ON i\.id = p\."invoiceId"/.test(text) ? r.currency : null);
    const live = rows().filter((r) => !unreleasedOnly || !r.released);
    if (/GROUP BY i\.currency/.test(text)) {
      const by = new Map<string, { currency: string; amountMinor: number; paymentCount: number }>();
      for (const r of live) {
        const c = currencyOf(r);
        if (!c) continue;
        const e = by.get(c) ?? { currency: c, amountMinor: 0, paymentCount: 0 };
        e.amountMinor += r.amountMinor;
        e.paymentCount += 1;
        by.set(c, e);
      }
      return [...by.values()].sort((a, b) => a.currency.localeCompare(b.currency));
    }
    return live.map((r) => ({ id: r.id, amountMinor: r.amountMinor, currency: currencyOf(r) }));
  });
  return { fn, seen };
}
