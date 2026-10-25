/**
 * An audit row written without a transaction is DROPPED — AuditLogService logs
 * an error and writes nothing ("a missing one is a bug, not a reason to
 * silently lose the audit record"). Nothing enforced it, and four call sites
 * did exactly that: the PUBLIC receipt and report-card verifications — each
 * under a comment saying it was audited, each returning a minor's record
 * (Golden Rule #5) — an operator replaying a payment webhook, and the
 * operator's attention queue. Found when the privileged worker logged the
 * fourth.
 *
 * Every `audit.record(...)` call passes the transaction it belongs to.
 */
import * as ts from "typescript";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(__dirname, "../../src");

function files(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) files(p, out);
    else if (p.endsWith(".ts") && !p.endsWith(".spec.ts")) out.push(p);
  }
  return out;
}

describe("an audit row is written inside a transaction", () => {
  const calls: Array<{ where: string; args: number }> = [];
  for (const f of files(SRC)) {
    const text = readFileSync(f, "utf8");
    if (!text.includes(".record(")) continue;
    const sf = ts.createSourceFile(f, text, ts.ScriptTarget.ES2022, true);
    const visit = (n: ts.Node) => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "record" &&
        /\baudit\b/i.test(n.expression.expression.getText(sf))
      ) {
        const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
        calls.push({ where: `${relative(SRC, f)}:${line + 1}`, args: n.arguments.length });
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  it("found the audit calls at all", () => {
    expect(calls.length).toBeGreaterThan(300);
  });

  it("passes the transaction on every one", () => {
    expect(calls.filter((c) => c.args < 2).map((c) => c.where)).toEqual([]);
  });
});
