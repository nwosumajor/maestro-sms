// Every method in the API that reaches the privileged database client — COMPUTED
// from source, so a new one cannot be missed by a list somebody keeps.
//
// A method reaches it when its body reads the injected PrivilegedDatabaseService
// (whatever the constructor named it — `privileged`, `db`, behind an alias
// token), or calls a member of the SAME class that does, followed transitively:
// a public method whose private helper reads the client is the method that
// needs the worker. Processors (classes extending WorkerHost) run only on the
// worker and are reported apart.
//
// Parsed with the TypeScript compiler, not regexes. // GOTCHA: a hand-rolled
// "first `{` after the parameters" reads `): Promise<{ … }> {` as a body that is
// the RETURN TYPE — the trap the engineering log records for another gate, and
// this one fell into it on its first draft, missing a third of the methods.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import * as ts from "typescript";

export const API_SRC = join(__dirname, "../../src");

/** The services that hold the privileged client. RETENTION_DATABASE is the
 *  shared PrivilegedDatabaseService in the app (`useExisting`), and its own
 *  client only in the one-shot retention CLI task. */
const HOLDER_TYPES = ["PrivilegedDatabaseService", "RetentionDatabaseService"];

export interface PrivilegedMethod {
  file: string;
  className: string;
  method: string;
  isPrivate: boolean;
  decorated: boolean;
  /** A BullMQ processor: runs on the worker by construction. */
  processor: boolean;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts") && !p.endsWith(".spec.ts") && !p.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

function hasDecorator(node: ts.Node, name: string): boolean {
  return (ts.canHaveDecorators(node) ? ts.getDecorators(node) ?? [] : []).some((d) => {
    const e = d.expression;
    return ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === name;
  });
}

/** `this.<name>` member names a node reads, anywhere inside it. */
function thisMembers(node: ts.Node): Set<string> {
  const out = new Set<string>();
  const visit = (n: ts.Node) => {
    if (ts.isPropertyAccessExpression(n) && n.expression.kind === ts.SyntaxKind.ThisKeyword) out.add(n.name.text);
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

export function privilegedMethods(): PrivilegedMethod[] {
  const found: PrivilegedMethod[] = [];
  for (const file of walk(API_SRC)) {
    const text = readFileSync(file, "utf8");
    if (!HOLDER_TYPES.some((t) => text.includes(t))) continue;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
    sf.forEachChild(function visitTop(node) {
      if (!ts.isClassDeclaration(node) || !node.name) return;
      const processor = (node.heritageClauses ?? []).some((h) => h.types.some((t) => t.expression.getText(sf) === "WorkerHost"));
      // The members holding the service: constructor parameters (and fields) typed PrivilegedDatabaseService.
      const holders = new Set<string>();
      for (const m of node.members) {
        if (ts.isConstructorDeclaration(m)) {
          for (const p of m.parameters) if (HOLDER_TYPES.includes(p.type?.getText(sf) ?? "") && ts.isIdentifier(p.name)) holders.add(p.name.text);
        } else if (ts.isPropertyDeclaration(m) && HOLDER_TYPES.includes(m.type?.getText(sf) ?? "") && ts.isIdentifier(m.name)) {
          holders.add(m.name.text);
        }
      }
      if (holders.size === 0) return;
      const methods = node.members.filter(
        (m): m is ts.MethodDeclaration | ts.GetAccessorDeclaration => (ts.isMethodDeclaration(m) || ts.isGetAccessorDeclaration(m)) && !!m.body && !!m.name && ts.isIdentifier(m.name),
      );
      const reads = new Map(methods.map((m) => [(m.name as ts.Identifier).text, thisMembers(m.body!)]));
      // Calling a MARKED method is forwarded by that method itself, so it does
      // not make the caller privileged: propagate only through unmarked ones.
      const marked = new Set(methods.filter((m) => hasDecorator(m, "RunsPrivileged")).map((m) => (m.name as ts.Identifier).text));
      const touches = new Set([...reads].filter(([, r]) => [...holders].some((h) => r.has(h))).map(([n]) => n));
      for (let changed = true; changed; ) {
        changed = false;
        for (const [n, r] of reads) {
          if (!touches.has(n) && [...touches].some((t) => !marked.has(t) && r.has(t))) {
            touches.add(n);
            changed = true;
          }
        }
      }
      // A hook registered in the CONSTRUCTOR (or a field initialiser) is a door
      // too: `hooks.onFinalized(..., (tx, r) => this.apply(tx, r))` runs
      // `apply` in whichever process handled the approval — the API.
      for (const m of node.members) {
        if (!(ts.isConstructorDeclaration(m) && m.body) && !(ts.isPropertyDeclaration(m) && m.initializer)) continue;
        const r = thisMembers(ts.isConstructorDeclaration(m) ? m.body! : m.initializer!);
        for (const t of touches) {
          if (!marked.has(t) && r.has(t)) {
            found.push({ file: relative(API_SRC, file), className: node.name.text, method: `${t} (registered as a hook outside any method)`, isPrivate: false, decorated: false, processor });
          }
        }
      }
      for (const m of methods) {
        const name = (m.name as ts.Identifier).text;
        if (!touches.has(name)) continue;
        const mods = ts.getCombinedModifierFlags(m);
        found.push({
          file: relative(API_SRC, file),
          className: node.name.text,
          method: name,
          isPrivate: !!(mods & ts.ModifierFlags.Private) || ts.isGetAccessorDeclaration(m),
          decorated: hasDecorator(m, "RunsPrivileged"),
          processor,
        });
      }
    });
  }
  return found;
}
