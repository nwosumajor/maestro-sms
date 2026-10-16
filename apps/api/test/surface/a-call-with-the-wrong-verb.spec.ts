// =============================================================================
// A screen that calls the right PATH with the wrong METHOD
// =============================================================================
// The task board's "Mark complete" and an assignee's own status buttons POSTed
// to routes the API declares as PUT. Both answered 404, so neither button had
// ever worked — and every gate passed, because the surface gates ask whether a
// web call names a route that EXISTS, and the path did. A 404 from a button
// reads as "not found" to the person pressing it, never as "wrong verb".
//
// This walks every web call made through the shared senders, resolves its path
// shape against the routes the API declares, and fails when the path matches a
// route but none with the method the screen uses. A path that matches no route
// at all is a different defect, with its own gate.
// =============================================================================

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { apiRoutes } from "../support/api-routes";

const WEB = join(__dirname, "../../../web");

function webFiles(): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d)) {
      if (e === "node_modules" || e === ".next" || e === "__tests__") continue;
      const f = join(d, e);
      if (statSync(f).isDirectory()) walk(f);
      else if (/\.tsx?$/.test(f)) out.push(f);
    }
  };
  for (const d of ["app", "components", "lib"]) walk(join(WEB, d));
  return out;
}

// The shared senders, and the method each one sends. `apiGet` is GET-only and
// cannot be wrong in this way.
const SENDERS: Array<[RegExp, (m: RegExpMatchArray) => string]> = [
  [/\bpostSms[^(\n]*\(\s*[`"']([^`"']+)[`"']/g, () => "POST"],
  [/\bpostWithStepUp[^(\n]*\(\s*[`"']([^`"']+)[`"']/g, () => "POST"],
  [/\bsendSms[^(\n]*\(\s*["'`]([A-Z]+)["'`]\s*,\s*[`"']([^`"']+)[`"']/g, (m) => m[1]],
  [/\bsendWithStepUp[^(\n]*\(\s*["'`]([A-Z]+)["'`]\s*,\s*[`"']([^`"']+)[`"']/g, (m) => m[1]],
];

const routeRe = (p: string) =>
  new RegExp(
    "^" +
      p
        .split("/")
        .filter(Boolean)
        .map((s) => (s.startsWith(":") ? "[^/]+" : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
        .join("/") +
      "$",
  );

describe("every web call uses the method its route declares", () => {
  const routes = apiRoutes().map((r) => ({ method: r.method, path: r.path, re: routeRe(r.path) }));
  const calls: Array<{ file: string; method: string; raw: string; shape: string }> = [];
  for (const f of webFiles()) {
    const src = readFileSync(f, "utf8");
    for (const [re, methodOf] of SENDERS) {
      for (const m of src.matchAll(re)) {
        const raw = m[m.length - 1];
        const shape = raw.split("?")[0].split("/").filter(Boolean).map((s) => (s.includes("${") ? "X" : s)).join("/");
        calls.push({ file: f.replace(WEB, "apps/web"), method: methodOf(m), raw, shape });
      }
    }
  }

  it("found the calls it is about (a walk that finds nothing must not pass)", () => {
    expect(routes.length).toBeGreaterThan(500);
    expect(calls.length).toBeGreaterThan(200);
  });

  it("no call reaches a real path with a method the API does not serve there", () => {
    const wrong = calls
      .map((c) => ({ c, matches: routes.filter((r) => r.re.test(c.shape)) }))
      .filter(({ c, matches }) => matches.length > 0 && !matches.some((r) => r.method === c.method))
      .map(({ c, matches }) => `${c.file}: ${c.method} ${c.raw} — the API declares ${[...new Set(matches.map((r) => r.method))].join("/")}`);
    expect(wrong).toEqual([]);
  });
});
