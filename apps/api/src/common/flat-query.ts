// =============================================================================
// Every query parameter is ONE STRING (finding F35, and the class behind it)
// =============================================================================
// Express's default "extended" parser is `qs`, which turns
// `?reference[startsWith]=MM-` into an OBJECT and `?id[not]=x` into an operator.
// Handlers here type a query parameter as `string` and hand it to Prisma, where
// an object is read as a FILTER — `{ startsWith: "MM-" }` matches every row a
// caller can see, not the one they named. That is what exposed other families'
// mobile-money attempts; it is the same hole on any route that forgot a pipe.
//
// No route in this API reads a nested or repeated query parameter (checked:
// every handler types its queries as plain strings), so the parser is narrowed
// for all of them at once: a key maps to a string, a repeated key keeps its
// LAST value, and brackets are part of the key's name rather than syntax. A
// route that validates still validates; one that does not can no longer be
// handed an object.
// =============================================================================

export function flatQuery(raw: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const [k, v] of new URLSearchParams(raw)) {
    // `__proto__` and friends are inert on a null-prototype object, but are
    // never a parameter this API reads either.
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    out[k] = v;
  }
  return out;
}
