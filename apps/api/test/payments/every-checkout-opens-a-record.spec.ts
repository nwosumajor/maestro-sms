/**
 * A hosted checkout is never asked for without a checkout record.
 *
 * Stage 4 gave invoice payments a `payment_attempt`; four other checkouts went
 * on asking the provider with nothing written first. Computed from source: every
 * file that asks Paystack or Stripe for a checkout must open the record — the
 * invoice path's `withAttempt` or the shared `beginCheckoutInTx` — so a fifth
 * cannot be written without it.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { stripComments } from "../support/strip-comments";

const root = join(__dirname, "../../src");
const files: string[] = [];
const walk = (dir: string) => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full);
    else if (e.name.endsWith(".ts") && !e.name.endsWith(".spec.ts")) files.push(full);
  }
};
walk(root);

describe("every checkout opens a record", () => {
  const code = (f: string) => stripComments(readFileSync(f, "utf8"));
  // The provider services themselves define these calls; they are not callers.
  const callers = files.filter(
    (f) => !/payments\/(paystack|stripe)\.service\.ts$/.test(f) && /\.(paystack|stripe)\.(initialize|createCheckoutSession)\(/.test(code(f)),
  );

  it("finds the checkout callers (a scan that found none proves nothing)", () => {
    expect(callers.length).toBeGreaterThanOrEqual(5);
  });

  it("each one opens the checkout record before asking the provider", () => {
    const missing = callers.filter((f) => !/\b(beginCheckoutInTx|this\.withAttempt)\(/.test(code(f))).map((f) => relative(root, f));
    expect(missing).toEqual([]);
  });
});
