// EVERY FEE MESSAGE TO A FAMILY SAYS WHOSE BILL AND WHAT FOR.
// A guardian with three children was told "Invoice INV-… has an outstanding
// balance of ₦150,000" — no child, no class, no purpose. See fees/bill-facts.ts.
import { readFileSync, readdirSync, statSync } from "fs";
import path from "path";
import { billBlock, billFacts, familyMessage, familyTitle, gatewayFields, purposeOf, pupilLine, type BillFacts } from "../../src/fees/bill-facts";
import type { TenantTx } from "../../src/integrity/integrity.foundation";

const fmt = { money: (m: number, c: string) => `${c} ${(m / 100).toFixed(2)}`, date: (d: Date) => d.toISOString().slice(0, 10) };
const bill = (over: Partial<BillFacts> = {}): BillFacts => ({
  invoiceId: "inv-1", reference: "INV-2026-000123", studentId: "ada", pupilName: "Ada Obi", className: "JSS 2A",
  admissionNumber: "SA/2024/017", purpose: "First Term · 2026/2027 — Tuition, Books", totalMinor: 15_000_000,
  currency: "NGN", dueDate: new Date("2027-01-15T00:00:00Z"), ...over,
});

describe("the words", () => {
  it("a purpose is derived from the term, session and what the bill is made of", () => {
    expect(purposeOf({ term: "First Term", session: "2026/2027", schedule: null, lines: ["Tuition", "Books", "Uniform", "Bus", "PTA"] }))
      .toBe("First Term · 2026/2027 — Tuition, Books, Uniform and 2 more");
    expect(purposeOf({ term: null, session: "2026/2027", schedule: "SS1 fees", lines: ["Tuition"] })).toBe("2026/2027 — SS1 fees");
    expect(purposeOf({ term: null, session: null, schedule: null, lines: [] })).toBe("School fees");
  });

  it("names the pupil with class and admission number, leaving out what is unknown", () => {
    expect(pupilLine(bill())).toBe("Ada Obi · JSS 2A · Adm. no. SA/2024/017");
    expect(pupilLine(bill({ className: null, admissionNumber: null }))).toBe("Ada Obi");
  });

  it("the pupil leads the subject line — two children, and more", () => {
    expect(familyTitle("Fee reminder", ["Ada Obi"])).toBe("Fee reminder — Ada Obi");
    expect(familyTitle("New school fees invoice", ["Ada", "Tunde", "Ngozi"])).toBe("New school fees invoice — Ada, Tunde and 1 more");
  });

  it("a family with two children sees each child named once, with their own bills under them", () => {
    const body = billBlock(
      [bill(), bill({ invoiceId: "inv-2", reference: "INV-2026-000124", purpose: "First Term · 2026/2027 — Bus" }),
       bill({ invoiceId: "inv-3", studentId: "tunde", pupilName: "Tunde Obi", className: "Primary 4", reference: "INV-2026-000130" })],
      fmt,
    );
    expect(body.match(/Pupil: Ada Obi/g)).toHaveLength(1);
    expect(body.match(/Pupil: Tunde Obi · Primary 4/g)).toHaveLength(1);
    expect(body).toContain("Invoice: INV-2026-000124 · NGN 150000.00 · due 2027-01-15");
    expect(body.indexOf("INV-2026-000124")).toBeLessThan(body.indexOf("Tunde Obi"));
  });

  it("degrades to the sentence alone when the facts could not be found — a notice never fails over its decoration", () => {
    expect(familyMessage([], "Payment receipt", "We received NGN 100.", fmt)).toEqual({ title: "Payment receipt", body: "We received NGN 100." });
  });

  it("the gateway record names the pupil, invoice and purpose", () => {
    const fields = gatewayFields([bill(), bill({ reference: "INV-2026-000124" })]);
    expect(Object.fromEntries(fields.map((f) => [f.variable_name, f.value]))).toEqual({
      pupil: "Ada Obi", class: "JSS 2A", admission_number: "SA/2024/017",
      invoice: "INV-2026-000123, INV-2026-000124", purpose: "First Term · 2026/2027 — Tuition, Books",
    });
  });
});

describe("the lookup is batched — it does not grow with the number of bills", () => {
  function tx(n: number) {
    const calls: string[] = [];
    const rec = (name: string, rows: unknown[]) => jest.fn(async () => { calls.push(name); return rows; });
    const ids = Array.from({ length: n }, (_, i) => `inv-${i}`);
    const t = {
      invoice: { findMany: rec("invoice", ids.map((id, i) => ({ id, reference: `R${i}`, studentId: `s${i}`, totalMinor: 1, currency: "NGN", dueDate: new Date(), termId: "t", academicSessionId: "y", scheduleId: null, lineItems: [{ description: "Tuition" }] }))) },
      user: { findMany: rec("user", ids.map((_, i) => ({ id: `s${i}`, name: `Pupil ${i}` }))) },
      studentProfile: { findMany: rec("profile", []) },
      // The current class (first ACTIVE by name) is one raw query.
      $queryRaw: rec("class", []),
      term: { findMany: rec("term", [{ id: "t", name: "First Term" }]) },
      academicSession: { findMany: rec("session", [{ id: "y", name: "2026/2027" }]) },
      feeSchedule: { findMany: rec("schedule", []) },
    } as unknown as TenantTx;
    return { t, ids, calls };
  }
  it.each([1, 500])("%i bill(s): the same handful of queries", async (n) => {
    const { t, ids, calls } = tx(n);
    const facts = await billFacts(t, ids);
    expect(facts.size).toBe(n);
    expect(calls.length).toBeLessThanOrEqual(7);
    expect(facts.get("inv-0")!.purpose).toBe("First Term · 2026/2027 — Tuition");
  });
});

// COMPUTED from source: a family fee notice whose title is a hand-written
// literal skipped the builder. Only a helper that decorates for itself may
// take a literal (library's notifyFine, which names the pupil inside).
describe("no family fee notice skips the builder", () => {
  const FAMILY_TYPES = /type: "(INVOICE_ISSUED|FEE_REMINDER|INVOICE_DUE_SOON|PAYMENT_RECEIVED|PAYMENT_PENDING|PAYMENT_FAILED|PAYMENT_REVERSED|REFUND_UPDATE)"/;
  const DECORATING_HELPERS = /this\.notifyFine\(/;
  function walk(dir: string, out: string[] = []): string[] {
    for (const e of readdirSync(dir)) {
      const p = path.join(dir, e);
      if (statSync(p).isDirectory()) walk(p, out);
      else if (p.endsWith(".ts") && !p.endsWith(".spec.ts")) out.push(p);
    }
    return out;
  }
  it("finds the notices, and none carries a literal title", () => {
    const root = path.join(__dirname, "../../src");
    let found = 0;
    const offenders: string[] = [];
    for (const f of walk(root)) {
      const lines = readFileSync(f, "utf8").split("\n");
      lines.forEach((l, i) => {
        if (!FAMILY_TYPES.test(l)) return;
        found++;
        const ahead = lines.slice(i, i + 5).join("\n");
        const behind = lines.slice(Math.max(0, i - 3), i + 1).join("\n");
        if (/\btitle:\s*(?:[`"']|\w+\s*\?\s*[`"'])/.test(ahead) && !DECORATING_HELPERS.test(behind)) {
          offenders.push(`${path.relative(root, f)}:${i + 1}`);
        }
      });
    }
    expect(found).toBeGreaterThan(15);
    expect(offenders).toEqual([]);
  });
});
