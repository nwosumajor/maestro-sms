// =============================================================================
// A `$queryRaw` double that models the invoice-number SEQUENCE
// =============================================================================
// Every writer that raises an invoice now reserves its number with one atomic
// upsert on `document_sequence` (`src/fees/invoice-number.ts`). A tx double
// with no `$queryRaw` — or one answering `[]` to everything — fails there in a
// way that reads as a code fault, which is the fixture trap this repo keeps
// recording. This models the CONTRACT: a per-school counter that hands out
// consecutive numbers, so a test can also assert what it was given.
//
// `$queryRaw` is a TAGGED TEMPLATE: the double receives (strings, ...values).
// Any other raw query is passed to `fallback`, so a double that already had a
// `$queryRaw` for its own purpose keeps it.
// =============================================================================

type Tagged = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;

export function invoiceSequenceQueryRaw(fallback: Tagged = async () => []): Tagged & { issued: string[] } {
  const next = new Map<string, number>();
  const issued: string[] = [];
  const fn = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    if (!strings.join("?").includes('"document_sequence"')) return fallback(strings, ...values);
    // VALUES (gen_random_uuid(), schoolId, kind, prefix, year, 1 + count, now()) … + count …
    // One counter per (school, KIND): invoices and credit notes never share one.
    const [schoolId, kind, prefix, year, , count] = values as [string, string, string, number, number, number];
    const key = `${schoolId}:${kind}`;
    const after = (next.get(key) ?? 1) + count;
    next.set(key, after);
    for (let n = after - count; n < after; n++) issued.push(`${prefix}-${year}-${String(n).padStart(6, "0")}`);
    return [{ prefix, year, nextValue: after }];
  }) as Tagged & { issued: string[] };
  fn.issued = issued;
  return fn;
}
