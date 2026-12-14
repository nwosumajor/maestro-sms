// A route behind @RequireStepUp answers 403 "step-up required" until the
// caller re-enters their password. The web asks for it in ONE place —
// `sendWithStepUp` (lib/stepup.ts) opens the password prompt on that 403 and
// retries. A screen that writes to such a route with a plain `fetch`/`sendSms`
// never shows the prompt: the user sees "step-up required", nothing saves, and
// there is no way forward. Found on the payment-channel switchboard, then by
// this gate on a settlement release and the register-reminder hour.
//
// The set is COMPUTED: every @RequireStepUp route in the API, matched by
// METHOD and path against every web file that writes to it.
import { readFileSync, readdirSync, statSync } from "fs";
import path from "path";

const REPO = path.join(__dirname, "../../../..");
const API = path.join(REPO, "apps/api/src");
const WEB = path.join(REPO, "apps/web");

function walk(dir: string, ext: RegExp, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    if (e === "node_modules" || e === ".next" || e === "__tests__") continue;
    const p = path.join(dir, e);
    if (statSync(p).isDirectory()) walk(p, ext, out);
    else if (ext.test(p)) out.push(p);
  }
  return out;
}

type Route = { method: string; path: string };

function stepUpRoutes(): Route[] {
  const out: Route[] = [];
  for (const f of walk(API, /\.controller\.ts$/)) {
    const s = readFileSync(f, "utf8");
    const base = /@Controller\(\s*"?([^")]*)"?\s*\)/.exec(s)?.[1] ?? "";
    const lines = s.split("\n");
    lines.forEach((l, i) => {
      if (!l.includes("@RequireStepUp")) return;
      // The verb decorator sits in the same decorator stack, above or below.
      for (let j = Math.max(0, i - 8); j < Math.min(lines.length, i + 8); j++) {
        const m = /@(Post|Put|Patch|Delete)\(\s*"([^"]*)"/.exec(lines[j]);
        if (m) { out.push({ method: m[1].toUpperCase(), path: [base, m[2]].filter(Boolean).join("/").replace(/^\/+/, "") }); break; }
      }
    });
  }
  return out;
}

function pathRegex(p: string): RegExp {
  const parts = p.split("/").map((x) => (x.startsWith(":") ? "(?:\\$\\{[^}]+\\}|[^/\"'`]+)" : x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  return new RegExp(`(?:/api/sms/|["'\`])${parts.join("/")}["'\`?]`, "g");
}

describe("every screen that writes to a step-up route asks for the password", () => {
  const routes = stepUpRoutes();
  const files = [...walk(path.join(WEB, "components"), /\.tsx?$/), ...walk(path.join(WEB, "app"), /\.tsx?$/)];

  it("found the routes and the screens", () => {
    expect(routes.length).toBeGreaterThan(30);
    expect(files.length).toBeGreaterThan(200);
  });

  it("none writes past the prompt", () => {
    const offenders: string[] = [];
    for (const f of files) {
      const s = readFileSync(f, "utf8");
      if (/sendWithStepUp|postWithStepUp|x-stepup/.test(s)) continue;
      for (const r of routes) {
        for (const m of s.matchAll(pathRegex(r.path))) {
          // Is this occurrence a WRITE with this route's verb? Look at the call
          // around it: sendSms("PUT", "...") before, or fetch(..., { method: "PUT" }) after.
          const around = s.slice(Math.max(0, (m.index ?? 0) - 40), (m.index ?? 0) + 260);
          if (new RegExp(`["'\`]${r.method}["'\`]`).test(around)) {
            offenders.push(`${path.relative(WEB, f)} -> ${r.method} ${r.path}`);
          }
        }
      }
    }
    expect([...new Set(offenders)]).toEqual([]);
  });
});
