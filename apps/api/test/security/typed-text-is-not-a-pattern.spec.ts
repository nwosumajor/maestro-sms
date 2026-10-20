// =============================================================================
// Typed text in a LIKE search is text, not a pattern
// =============================================================================
// Prisma's `contains` / `startsWith` / `endsWith` pass `%` and `_` through as
// wildcards: "%" in the fees search matched every bill. Every value given to
// one must be a literal, a named CONSTANT, or go through `likeLiteral(...)`;
// every hand-built `%…%` pattern must be built from `likeLiteral(...)` too.
// A new search box that forgets fails here, naming the file and line.
// =============================================================================

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..", "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") && !p.endsWith(".spec.ts") ? [p] : [];
  });
}

/** What follows `contains:` and friends is safe when it is plainly not typed text. */
const SAFE_VALUE = /^(likeLiteral\(|"|'|`(?!.*\$\{)|[A-Z][A-Z0-9_]*\b|\[|string\b|literal\b)/;

describe("typed text in a LIKE search", () => {
  const all = files(SRC);

  it("scanned the source at all", () => {
    expect(all.length).toBeGreaterThan(200);
  });

  it("every contains / startsWith / endsWith value is a literal, a constant, or likeLiteral(...)", () => {
    const offenders: string[] = [];
    for (const f of all) {
      readFileSync(f, "utf8").split("\n").forEach((line, i) => {
        if (/^\s*(\/\/|\*)/.test(line)) return;
        for (const m of line.matchAll(/\b(contains|startsWith|endsWith):\s*([^\s].*)$/g)) {
          if (!SAFE_VALUE.test(m[2])) offenders.push(`${f.split("/src/")[1]}:${i + 1}: ${line.trim().slice(0, 100)}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it("every hand-built %…% pattern is built from likeLiteral(...)", () => {
    const offenders: string[] = [];
    for (const f of all) {
      readFileSync(f, "utf8").split("\n").forEach((line, i) => {
        if (/`%\$\{/.test(line) && !/likeLiteral\(|\$\{literal\}/.test(line)) offenders.push(`${f.split("/src/")[1]}:${i + 1}: ${line.trim().slice(0, 100)}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
