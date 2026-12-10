// =============================================================================
// A field for an amount, a rate or a count takes ONLY a number
// =============================================================================
// `type="number"` lets `e`, `+` and `-` through and Firefox accepts letters;
// `inputMode="decimal"` is a keyboard hint and the field takes any text. On the
// platform's own take-rate form that meant a typo in the cap saved as NO CAP
// and a typo in the flat fee saved as ZERO, with nothing said either way.
//
// Every such field now goes through ONE component, `NumberInput`, and this gate
// fails on a new one that does not — computed from the source, so it covers
// screens nobody remembered to list.
// =============================================================================

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { keepNumber, rangeProblem } from "../../components/ui/number-input";

const WEB = path.join(__dirname, "../..");
const EXEMPT = new Set([
  "components/ui/number-input.tsx", // the one place a numeric field is BUILT
]);

/**
 * Each <Input …> / <input …> tag IN FULL. A regex up to the first `>` stops at
 * the `=>` of an `onChange={(e) => …}` and never sees a `type` written after it.
 */
function inputTags(src: string): Array<{ tag: string; at: number }> {
  const out: Array<{ tag: string; at: number }> = [];
  for (const m of src.matchAll(/<(Input|input)(?=[\s/>])/g)) {
    let depth = 0;
    let quote: string | null = null;
    let j = m.index! + m[0].length;
    for (; j < src.length; j++) {
      const c = src[j];
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (c === ">" && depth === 0) break;
    }
    out.push({ tag: src.slice(m.index!, j + 1), at: m.index! });
  }
  return out;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    if (e === "node_modules" || e === ".next" || e === "__tests__") continue;
    const f = path.join(dir, e);
    if (statSync(f).isDirectory()) walk(f, out);
    else if (f.endsWith(".tsx")) out.push(f);
  }
  return out;
}

describe("what a number field keeps", () => {
  it("keeps digits only for a whole number, and drops separators rather than misreading them", () => {
    expect(keepNumber("12a3", 0)).toBe("123");
    expect(keepNumber("1e5", 0)).toBe("15");
    expect(keepNumber("-40", 0)).toBe("40");
    expect(keepNumber("50,000", 0)).toBe("50000");
    expect(keepNumber("2.5", 0)).toBe("25"); // no decimal point in a whole-number field
  });

  it("keeps one decimal point and no more places than the field allows", () => {
    expect(keepNumber("1.5", 2)).toBe("1.5");
    expect(keepNumber("1.567", 2)).toBe("1.56");
    expect(keepNumber("1.2.3", 2)).toBe("1.23");
    expect(keepNumber("2,0OO.50", 2)).toBe("20.50"); // letter O is not a zero
    expect(keepNumber("₦ 1,500.00", 2)).toBe("1500.00");
  });

  it("says when a value is out of range, so the form refuses to save it", () => {
    expect(rangeProblem("11", 0, 10)).toMatch(/no more than 10/);
    expect(rangeProblem("0", 1, undefined)).toMatch(/at least 1/);
    expect(rangeProblem("5", 0, 10)).toBe("");
    expect(rangeProblem("", 1, 10)).toBe(""); // empty is `required`'s call, not this one
  });
});

describe("every numeric field in the web app", () => {
  const files = walk(path.join(WEB, "components")).concat(walk(path.join(WEB, "app")));

  it("scans something", () => {
    expect(files.length).toBeGreaterThan(200);
  });

  it("is a NumberInput — never a bare type=number or a decimal keyboard hint on a text field", () => {
    const offenders: string[] = [];
    for (const f of files) {
      const rel = path.relative(WEB, f);
      if (EXEMPT.has(rel)) continue;
      const src = readFileSync(f, "utf8");
      // Only form fields: <Input …> or <input …>. A chart's XAxis type="number" is not one.
      for (const { tag, at } of inputTags(src)) {
        if (/\btype=(?:"number"|\{"number"\})|\binputMode="(?:decimal|numeric)"/.test(tag)) {
          offenders.push(`${rel}:${src.slice(0, at).split("\n").length}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("is used where money and rates are entered", () => {
    // The sweep was the point: if these lose it, the gate above is passing
    // because the field moved, not because it is safe.
    for (const rel of [
      "components/operator/PlatformFeeManager.tsx",
      "components/fees/RecordPaymentForm.tsx",
      "components/fees/FeesAdmin.tsx",
      "components/hr/SalaryChanges.tsx",
      "components/operator/CostRatesForm.tsx",
    ]) {
      expect(readFileSync(path.join(WEB, rel), "utf8")).toMatch(/<NumberInput\b/);
    }
  });
});
