// =============================================================================
// A tenant's data is not somebody else's cache entry
// =============================================================================
// Measured on the running stack before this: `/students`, `/invoices`,
// `/notifications`, `/analytics/overview` and `/hr/employees` all answered 200
// with `cache-control: null`, and a `Vary` naming only Next's RSC headers.
//
// LATENT AT THE EDGE, and said so honestly: CloudFront runs
// `Managed-CachingDisabled` for every page and API call — it caches only hashed
// build output, on paths that forward no cookies — and the shipped nginx has no
// `proxy_cache`, all pinned below. What it is not latent for is everything this
// platform does not own — a school's own network proxy, and the browser's disk
// cache and back-button on the shared scan desk and attendance kiosk.
//
// TWO PLACES, and the second is the one that reaches the browser. The BFF
// proxy REBUILDS the header set from scratch (`const out = { "Content-Type":
// ct }`), and its own comment already says why that matters — it re-adds
// `X-Content-Type-Options` for exactly this reason. Whatever it does not name
// does not arrive.
// =============================================================================

import { readFileSync } from "node:fs";
import { stripComments } from "../support/strip-comments";
import { join } from "node:path";

const API_SRC = join(__dirname, "..", "..", "src");
const WEB = join(__dirname, "..", "..", "..", "web");


describe("the API's own responses", () => {
  const mw = stripComments(readFileSync(join(API_SRC, "common", "no-store.middleware.ts"), "utf8"));

  it("sets a private, no-store Cache-Control", () => {
    expect(mw).toMatch(/setHeader\(\s*"Cache-Control",\s*"private, no-store"\s*\)/);
  });

  it("varies on the things that identify the caller", () => {
    // Belt and braces for a cache that ignores `no-store` but honours a key.
    // Without this a URL is the whole key and two sessions collide.
    expect(mw).toMatch(/setHeader\(\s*"Vary",\s*"[^"]*Cookie[^"]*"\s*\)/);
  });

  it("is wired into every route, ahead of anything that can respond", () => {
    const app = stripComments(readFileSync(join(API_SRC, "app.module.ts"), "utf8"));
    const apply = app.match(/consumer\.apply\(([^)]*)\)\.forRoutes\("\*"\)/);
    expect(apply).not.toBeNull();
    const names = apply![1].split(",").map((n) => n.trim());
    expect(names).toContain("NoStoreMiddleware");
    // A guard that short-circuits still gets the header if this runs first.
    expect(names.indexOf("NoStoreMiddleware")).toBe(0);
  });
});

describe("the BFF proxy, which owns the headers it rebuilds", () => {
  const route = stripComments(readFileSync(join(WEB, "app", "api", "sms", "[...path]", "route.ts"), "utf8"));

  it("builds its header set from scratch — so it must name what it wants", () => {
    // The premise of the two assertions below. If this stops being true the
    // proxy is forwarding the API's headers and they may cover it instead.
    expect(route).toMatch(/const out: Record<string, string> = \{/);
  });

  it("names Cache-Control on the response the browser actually sees", () => {
    expect(route).toMatch(/out\["Cache-Control"\]\s*=\s*"private, no-store"/);
  });

  it("names Vary, so a shared cache cannot key on the URL alone", () => {
    expect(route).toMatch(/out\["Vary"\]\s*=\s*"[^"]*Cookie[^"]*"/);
  });

  it("still names the header set it already had, which this must not displace", () => {
    // Regression guard: these were the point of the rebuild in the first place
    // (a stored-XSS hole and every broken CSV export).
    expect(route).toMatch(/out\["X-Content-Type-Options"\]/);
    expect(route).toMatch(/out\["Content-Security-Policy"\]/);
    expect(route).toMatch(/out\["Content-Disposition"\]/);
  });
});

describe("the PUBLIC proxy, which deliberately differs", () => {
  const pub = readFileSync(join(WEB, "app", "api", "public", "[...path]", "route.ts"), "utf8");

  it("does not carry the no-store across, and says why", () => {
    // A decision, not an oversight: everything through there is the school
    // directory, plan pricing and vacancy listings — identical for every caller
    // and personal to nobody. Pinned so the difference stays deliberate.
    expect(stripComments(pub)).not.toMatch(/Cache-Control/);
    expect(pub).toMatch(/DELIBERATELY NO `Cache-Control`/);
  });

  it("still serves nothing personal and nothing binary", () => {
    // The premise of the line above. `@Public` byte routes live on the
    // AUTHENTICATED controllers (the applicant CV, the supplied-document file);
    // if one ever appears under /public/*, this proxy would both corrupt it
    // (`res.text()`) and leave it cacheable.
    const publicControllers = [
      "public/public.controller.ts",
      "documents/public-documents.controller.ts",
      "hr/attendance.controller.ts",
    ];
    for (const rel of publicControllers) {
      const src = stripComments(readFileSync(join(API_SRC, rel), "utf8"));
      expect(src).not.toMatch(/StreamableFile/);
    }
  });
});

describe("nothing in the deployment quietly caches instead", () => {
  const TF = join(__dirname, "..", "..", "..", "..", "infrastructure");

  // A caching behaviour WAS added later — for build output whose name is a hash
  // of its bytes — and this is where the claim changed loudly, as intended. It
  // used to assert there was no `ordered_cache_behavior` at all; it now pins the
  // narrower rule that still makes "a tenant's data is not a cache entry" true:
  // only hashed static paths are cached, and nothing that identifies a caller
  // reaches the origin on them, so the origin cannot render anything personal.
  // HCL comments are `#`, not JavaScript's — `stripComments` read an apostrophe
  // in one ("auth'd") as an opening quote and swallowed the rest of the file.
  // No value in this file contains a `#`, so a line-tail strip is exact.
  const cf = readFileSync(join(TF, "terraform", "cloudfront.tf"), "utf8").replace(/#.*$/gm, "");
  /** The body of every `<name> { … }` block, by brace matching. */
  const blocks = (src: string, name: string): string[] => {
    const out: string[] = [];
    for (let at = src.indexOf(`${name} {`); at !== -1; at = src.indexOf(`${name} {`, at + 1)) {
      let depth = 0;
      for (let i = src.indexOf("{", at); i < src.length; i++) {
        if (src[i] === "{") depth++;
        else if (src[i] === "}" && --depth === 0) { out.push(src.slice(at, i + 1)); break; }
      }
    }
    return out;
  };
  const CACHEABLE = ["/_next/static/*", "/_img/*"];

  it("the DEFAULT behaviour — every page and API call — is still CachingDisabled", () => {
    const [def] = blocks(cf, "default_cache_behavior");
    expect(def).toMatch(/cache_policy_id\s*=\s*data\.aws_cloudfront_cache_policy\.disabled\.id/);
    expect(cf).toMatch(/name\s*=\s*"Managed-CachingDisabled"/);
  });

  it("caches ONLY hashed build output, by GET/HEAD, forwarding nothing that identifies a caller", () => {
    const ordered = blocks(cf, "ordered_cache_behavior");
    expect(ordered.length).toBeGreaterThan(0); // a walk that finds nothing must not pass
    for (const b of ordered) {
      const path = (b.match(/path_pattern\s*=\s*"([^"]+)"/) ?? [])[1];
      // A new cached path must be argued like these two, then added here.
      expect(CACHEABLE).toContain(path);
      expect(b).toMatch(/allowed_methods\s*=\s*\["GET",\s*"HEAD"\]/);
      expect(b).toMatch(/cache_policy_id\s*=\s*data\.aws_cloudfront_cache_policy\.optimized\.id/);
      // No origin request policy: cookies and viewer headers never reach the
      // origin on a cached path, so nothing personal can be rendered there.
      expect(b).not.toMatch(/origin_request_policy_id/);
    }
    // CachingOptimized is the managed policy that keys on (and forwards) none
    // of cookies, query string or headers.
    expect(readFileSync(join(TF, "terraform", "cdn-recordings.tf"), "utf8")).toMatch(
      /"optimized"\s*\{\s*name\s*=\s*"Managed-CachingOptimized"/,
    );
  });

  it("no cached path runs the web middleware, so no Set-Cookie can be cached", () => {
    // Measured before the exclusion: /_img answered with Auth.js's CSRF cookie.
    const mw = readFileSync(join(WEB, "middleware.ts"), "utf8");
    const matcher = (mw.match(/"\/\(\(\?!([^)]*)\)\.\*\)"/) ?? [])[1] ?? "";
    expect(matcher.split("|")).toEqual(expect.arrayContaining(["_next/static", "_img/"]));
  });

  it("the origin marks pre-built images immutable — otherwise the edge caches nothing", () => {
    const cfg = readFileSync(join(WEB, "next.config.mjs"), "utf8");
    expect(cfg).toMatch(/source:\s*"\/_img\/:path\*",\s*headers:\s*\[\{\s*key:\s*"Cache-Control",\s*value:\s*"public, max-age=31536000, immutable"/);
  });

  it("the shipped nginx has no proxy_cache", () => {
    expect(readFileSync(join(TF, "nginx", "nginx.conf"), "utf8")).not.toMatch(/proxy_cache\b/);
  });
});
