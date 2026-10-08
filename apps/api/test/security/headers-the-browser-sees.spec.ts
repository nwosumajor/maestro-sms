// =============================================================================
// The headers the browser actually receives
// =============================================================================
// The stored-XSS hole this backstops is fixed at its source (see
// test/documents/a-document-cannot-claim-to-be-code.spec.ts). What is pinned
// here is the layer BELOW that: what every response carries regardless.
//
// Two policies, for two different jobs:
//
//   - EVERY response from the web tier gets a baseline. Deliberately no
//     script-src: a real one needs a per-request nonce for the inline bootstrap
//     Next injects, which means running middleware on every route — and this
//     app's middleware is what redirects unauthenticated users, so widening its
//     matcher risks holding public pages hostage or opening a protected one.
//     That is its own change with its own verification. The four directives here
//     need no nonce and cannot break a page: nothing uses <object>/<embed>,
//     nothing sets a <base>, forms are server actions posting to this origin,
//     and the only iframe is the app framing somebody else — which
//     frame-ancestors does not govern.
//
//   - Everything PROXIED from the API is data or a download, never a page, so it
//     is sandboxed into an opaque origin with everything denied.
//
// Verified in a real headless Chrome against the running stack: five pages
// (login, home, dashboard, fees, admin) with an authenticated session produced
// ZERO violations and zero console errors — and the same instrumentation, told
// to inject a <base>, an <object> and a form posting to another host, reported
// all three blocked. A checker that reports nothing has to be shown capable of
// reporting something.
// =============================================================================

import { readFileSync, readdirSync } from "node:fs";
import { needsSession } from "../../../web/lib/public-routes";
import { stripComments } from "../support/strip-comments";
import { join } from "node:path";

const WEB = (p: string) => readFileSync(join(__dirname, "../../../web", p), "utf8");

describe("the baseline every response carries", () => {
  const config = stripComments(WEB("next.config.mjs"));

  it("applies to every path, not just the app routes", () => {
    // The public pages — login, the marketing home, /apply, /onboard — are
    // exactly the unauthenticated surface, and they are NOT in the middleware's
    // matcher. A header set there would have missed them.
    expect(config).toMatch(/source:\s*"\/:path\*"/);
  });

  it("blocks the injections that need no script to hurt", () => {
    for (const directive of [
      "object-src 'none'",      // plugin content
      "base-uri 'self'",        // rewriting every relative URL on the page
      "form-action 'self'",     // posting a form to somebody else's server
      "frame-ancestors 'self'", // being framed for clickjacking
    ]) {
      expect(config).toContain(directive);
    }
  });

  it("leaves script-src to the page policy, and never fakes one", () => {
    // The real script-src lives in middleware.ts, where a per-request nonce is
    // available. What must never appear ANYWHERE is 'unsafe-inline', which reads
    // as protection while allowing exactly the thing script-src exists to stop.
    expect(config).not.toMatch(/script-src/);
    expect(config).not.toMatch(/unsafe-inline/);
  });

  it("keeps nosniff at the tier that serves the browser", () => {
    expect(config).toContain("X-Content-Type-Options");
  });
});

describe("pages that are PRERENDERED, and why they cannot be", () => {
  // The regression this pins, and it shipped: a nonce is minted per REQUEST,
  // while a prerendered page's HTML is built ONCE — so its script tags can
  // never carry a matching nonce and every script on the page is refused. The
  // page still serves, and does nothing at all.
  //
  // /for-owners was broken this way for two commits. It was missed because the
  // CSP was verified against /login, /, /dashboard, /fees and /admin — every one
  // of them dynamic. A browser check that never opens a static page cannot see
  // this, which is why the rule is pinned here rather than left to the next
  // person to rediscover.
  //
  // Route segment config is only honoured in a SERVER file, so a "use client"
  // page needs a server shell to carry it — /apply/documents has one.
  const walkPages = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walkPages(join(dir, e.name)) : e.name === "page.tsx" ? [join(dir, e.name)] : [],
    );

  it("every page outside the signed-in app renders per request", () => {
    // Inside (app) the middleware's auth check already forces dynamic rendering.
    // The public pages are the ones at risk, and the ones users meet first.
    const appDir = join(__dirname, "../../../web/app");
    const offenders = walkPages(appDir)
      .filter((p) => !p.includes(`${"("}app${")"}`) && !p.includes("/api/"))
      .filter((p) => {
        const src = readFileSync(p, "utf8");
        // Any of the ways Next is told not to prerender. The homepage and the
        // legal pages reach it through a no-store fetch rather than the segment
        // config, and are dynamic in the build output either way — what matters
        // is that SOMETHING opts the page out, not which lever was used.
        return !/export const dynamic\s*=\s*"force-dynamic"|no-store|noStore\(|export const revalidate|\bauth\(\)|headers\(\)|cookies\(\)|searchParams/.test(src);
      })
      .map((p) => p.slice(appDir.length + 1));
    // A walk that finds nothing produces no offenders and passes with a green
    // tick. The magnitude is the only thing that tells "clean" from "blind" —
    // see a-gate-must-not-pass-by-finding-nothing.
    expect(walkPages(appDir).length).toBeGreaterThan(20);
    expect(offenders).toEqual([]);
  });
});

describe("the page policy", () => {
  const mw = stripComments(WEB("middleware.ts"));
  // The policy STRING moved to its own module so tests can drive the real
  // function; the middleware still mints the nonce and sets the headers.
  const policySrc = stripComments(WEB("lib/content-security-policy.ts"));

  it("carries a per-request nonce, not a static allowance", () => {
    expect(policySrc).toMatch(/nonce-\$\{nonce\}/);
    expect(mw).toMatch(/crypto\.randomUUID\(\)/);
    expect(mw).toMatch(/policy\(nonce\)/);
  });

  it("sets the policy on the REQUEST as well as the response", () => {
    // Next reads the nonce back out of the request's CSP header to stamp its own
    // inline bootstrap. Set it only on the way out and every page loses its
    // scripts — which is not a subtle failure, but is an invisible one to any
    // check that does not use a browser.
    // Anchored so `res.headers.set(...)` cannot satisfy the request half — the
    // first version of this assertion matched both lines and stayed green when
    // the request header was deleted.
    expect(mw).toMatch(/\n\s*headers\.set\("Content-Security-Policy", csp\);/);
    expect(mw).toMatch(/NextResponse\.next\(\{ request: \{ headers \} \}\)/);
    expect(mw).toMatch(/res\.headers\.set\("Content-Security-Policy", csp\);/);
  });

  it("never allows inline script wholesale", () => {
    for (const src of [mw, policySrc]) {
      expect(src).not.toMatch(/'unsafe-inline'[^;]*script/);
      expect(src).not.toMatch(/script-src[^`]*'unsafe-inline'/);
    }
  });

  it("still applies the auth rules to every prefix it used to", () => {
    // ANCHORED TO THE PROPERTY, not to the old implementation's shape. This
    // listed the protected prefixes as SUBSTRINGS of middleware.ts and went red
    // when the gate was INVERTED to default-deny — a change that strengthened
    // exactly what it guards, since eight signed-in sections had been missing
    // from that list and answered 200 with no session.
    //
    // The question is whether these paths need a session, so it asks the real
    // function. Losing one is an authentication hole, not a styling bug.
    for (const p of ["/dashboard", "/admin", "/fees", "/hr", "/operator", "/scan", "/manual", "/runbooks", "/account"]) {
      expect({ path: p, needsSession: needsSession(p) }).toEqual({ path: p, needsSession: true });
    }
    // ...and that the middleware actually consults it.
    expect(mw).toMatch(/isProtected\(pathname\)/);
    expect(mw).toMatch(/needsSession/);
  });

  it("matches a prefix only on a boundary", () => {
    // `/feesomething` must not be treated as `/fees`, and `/loginx` must not
    // inherit `/login`'s public grant — the boundary matters in BOTH directions
    // now that the list is an allowlist.
    expect(needsSession("/feesomething")).toBe(true);
    expect(needsSession("/loginx")).toBe(true);
    expect(needsSession("/login")).toBe(false);
    expect(needsSession("/login/whatever")).toBe(false);
  });

  it("lets the public in only where the product means to", () => {
    // The inverse risk of a default-deny gate: locking out the sign-in page, or
    // the certificate verifier a card-holder needs.
    for (const p of ["/", "/login", "/reset-password", "/apply", "/verify/card/x/y", "/icon.png"]) {
      expect({ path: p, needsSession: needsSession(p) }).toEqual({ path: p, needsSession: false });
    }
  });
});

describe("what comes back through a proxy", () => {
  for (const [label, path] of [
    ["the authenticated proxy", "app/api/sms/[...path]/route.ts"],
    ["the public proxy", "app/api/public/[...path]/route.ts"],
  ] as const) {
    it(`${label} sandboxes its response`, () => {
      const src = stripComments(WEB(path));
      expect(src).toContain("default-src 'none'; sandbox");
      expect(src).toContain("X-Content-Type-Options");
    });
  }
});
