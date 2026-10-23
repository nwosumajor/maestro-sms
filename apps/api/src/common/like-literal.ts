// =============================================================================
// Typed text in a LIKE search is TEXT, not a pattern
// =============================================================================
// Prisma's `contains` / `startsWith` / `endsWith` build a LIKE, and pass `%` and
// `_` through as WILDCARDS. So a search box was a pattern language nobody had
// been told about: "%" matched every bill on the fees list, "_" any one
// character. Under RLS it reached nothing outside the school — but a search
// that quietly answers a different question is wrong, and an input the
// platform does not control is not a secured input.
//
// Every `contains: <what somebody typed>` goes through here; the gate
// `typed-text-is-not-a-pattern` fails on one that does not.
// =============================================================================

/** Escape LIKE's metacharacters (`\`, `%`, `_`) so the text matches itself. */
export function likeLiteral(text: string): string {
  return text.replace(/[\\%_]/g, (m) => `\\${m}`);
}
