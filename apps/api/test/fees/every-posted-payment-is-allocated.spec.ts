// =============================================================================
// Every writer that posts money applies it (finance stage 5)
// =============================================================================
// From stage 5 an invoice's "paid" is the sum of its allocations. A deferred
// trigger refuses the commit of a POSTED payment that is not fully allocated —
// but a trigger only speaks when a path RUNS, and a writer no test drives would
// ship. This finds every place that creates a payment or moves one to POSTED,
// computed from the source, and requires each FILE that does so to allocate as
// many times: `allocatePayment(...)` or a nested `allocations: { create: … }`.
// "Count the doors": a new writer added without allocating fails here, named.
// =============================================================================

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { stripComments } from "../support/strip-comments";

const SRC = join(__dirname, "../../src");

function sources(): string[] {
  const out: string[] = [];
  (function walk(d: string) {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts") && !p.endsWith(".spec.ts")) out.push(p);
    }
  })(SRC);
  return out;
}

describe("every posted payment is allocated", () => {
  const files = sources().map((f) => ({ f: f.replace(SRC + "/", ""), src: stripComments(readFileSync(f, "utf8")) }));

  it("scanned the tree, and found the writers it exists to watch", () => {
    expect(files.length).toBeGreaterThan(300);
    const writers = files.filter((x) => /\b(tx|db|client)\.payment\.create\(/.test(x.src));
    // settlement, fees, payment plans, library, scholarship — at least these.
    expect(writers.length).toBeGreaterThanOrEqual(5);
  });

  it("each file that posts payments allocates as often as it posts", () => {
    const short: string[] = [];
    for (const { f, src } of files) {
      // Writers: a payment INSERT, or a claim that moves one to POSTED.
      const creates = (src.match(/\b\w+\.payment\.create\(/g) ?? []).length;
      const posts = (src.match(/payment\.updateMany\(\{[^]*?data:\s*\{\s*status:\s*"POSTED"/g) ?? []).length;
      const writes = creates + posts;
      if (writes === 0) continue;
      const allocations = (src.match(/\ballocatePayment\(/g) ?? []).length + (src.match(/\ballocations:\s*\{\s*create:/g) ?? []).length;
      // A create that may be PENDING_APPROVAL allocates conditionally (posted
      // now) and again at its approval claim — so the counts still match.
      if (allocations < writes) short.push(`${f}: ${writes} write(s), ${allocations} allocation(s)`);
    }
    expect(short).toEqual([]);
  });
});
