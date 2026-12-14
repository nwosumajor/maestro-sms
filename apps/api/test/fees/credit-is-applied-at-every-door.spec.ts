// CREDIT NEVER SITS WHILE THE PUPIL HAS AN OPEN BILL IT CAN PAY.
// Computed from source: every method that ISSUES a bill applies the pupil's
// credit to it, and every method that ADDS credit applies it to the pupil's
// open bills — through the one shared function (fees/credit-apply.ts).
import { readFileSync, readdirSync } from "fs";
import path from "path";

const SRC = path.join(__dirname, "../../src");
const DIRS = ["fees", "library", "hostel", "transport", "admissions", "scholarship"];

/** Methods that add credit but deliberately do not spend it, and why. */
const KEEPS_CREDIT: Record<string, string> = {
  "fees.service.ts#postAcross":
    "the person recording one payment across bills CHOSE to keep the excess as credit; it is spent on the next bill issued",
  "payment-plans.service.ts#addCreditFromTransfer": "runs only when the pupil has NO open bill — there is nothing to spend it on",
  "credit-move.ts#moveInvoiceMoneyToCredit": "the shared primitive; each caller decides (and is checked here)",
};

function methods(src: string): Array<{ name: string; body: string }> {
  const re = /^ {2}(?:private |public |protected )?(?:async )?(\w+)\s*[(<]|^export async function (\w+)\s*\(/gm;
  const starts = [...src.matchAll(re)].map((m) => ({ name: m[1] ?? m[2], at: m.index ?? 0 }));
  return starts.map((s, i) => ({ name: s.name, body: src.slice(s.at, starts[i + 1]?.at ?? src.length) }));
}

function scan() {
  const issuing: string[] = [];
  const adding: string[] = [];
  const missing: string[] = [];
  for (const dir of DIRS) {
    const root = path.join(SRC, dir);
    for (const f of readdirSync(root).filter((n) => n.endsWith(".ts") && !n.endsWith(".spec.ts"))) {
      const src = readFileSync(path.join(root, f), "utf8").replace(/\/\/.*$/gm, "");
      for (const m of methods(src)) {
        const key = `${f}#${m.name}`;
        if (/issuedAt:\s*(new Date\(\)|opts\.issue)/.test(m.body)) {
          issuing.push(key);
          if (!m.body.includes("applyCreditToInvoiceInTx(")) missing.push(`${key} issues a bill without applying credit`);
        }
        if (/reason:\s*"PREPAYMENT"|moveInvoiceMoneyToCredit\(/.test(m.body) && !/export async function moveInvoiceMoneyToCredit/.test(m.body)) {
          adding.push(key);
          if (!m.body.includes("applyCreditToOpenBillsInTx(") && !KEEPS_CREDIT[key]) missing.push(`${key} adds credit without applying it`);
        }
      }
    }
  }
  return { issuing, adding, missing };
}

describe("credit is applied at every door", () => {
  const { issuing, adding, missing } = scan();

  it("found the doors", () => {
    expect(issuing.length).toBeGreaterThan(2);
    expect(adding.length).toBeGreaterThan(3);
    expect(issuing).toEqual(expect.arrayContaining(["fees.service.ts#issueInvoice", "fees.service.ts#issueInvoices"]));
  });

  it("every one applies credit, or is a named exception with a reason", () => {
    expect(missing).toEqual([]);
  });

  it("every named exception still exists — a stale exemption is a hole with a note on it", () => {
    for (const key of Object.keys(KEEPS_CREDIT).filter((k) => !k.startsWith("credit-move"))) {
      expect(adding).toContain(key);
    }
  });
});
