import path from "node:path";
import { fileURLToPath } from "node:url";
import { MARK_WIDTHS, PHOTO_WIDTHS } from "./lib/images/widths.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Minimal, self-contained runtime for the container (copies only traced deps).
  output: "standalone",
  // Monorepo: trace workspace deps from the repo root so they're bundled.
  // (Next 14.2 moved this key under `experimental`.)
  experimental: {
    outputFileTracingRoot: path.join(__dirname, "../../"),
    // Runs `instrumentation.ts` when the server bootstraps, which is where the
    // API_BASE_URL check has to live: a throw inside a request handler is caught
    // by that page's own error handling and rendered as "try again later".
    instrumentationHook: true,
  },
  // Internal workspace packages ship raw TS; Next compiles them.
  transpilePackages: ["@sms/types", "@sms/tokens"],

  /**
   * Static images are PRE-BUILT (`pnpm build:images`), never resized at request
   * time: the loader maps each srcset width to a variant already on disk, so the
   * production image needs no `sharp` and the web tier does no encoding. The
   * srcset widths are the same list the build script writes — one definition in
   * `lib/images/widths.mjs`, so a width can never be asked for that does not exist.
   */
  images: {
    loader: "custom",
    loaderFile: "./lib/images/loader.ts",
    deviceSizes: [...PHOTO_WIDTHS],
    imageSizes: [...MARK_WIDTHS],
  },

  /**
   * The floor, for responses the page policy does not reach.
   *
   * `middleware.ts` sets the real policy — including a per-request nonce and a
   * `script-src` — on every PAGE. It deliberately does not run on /api or on
   * static output, so these headers stay as the floor beneath it: the two API
   * proxies add their own far stricter sandbox on top, and anything else served
   * from this tier still gets the directives that need no nonce.
   *
   * Pages therefore carry both policies. That is safe and intended — multiple
   * CSP headers are enforced as an intersection, so the stricter one wins.
   */
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          {
            key: "Content-Security-Policy",
            value: ["object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'self'"].join("; "),
          },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        ],
      },
      {
        // Pre-built images (`build:images`) carry a hash of their bytes in the
        // name, so a changed photo is a NEW url and an old one never changes:
        // cache for a year, like /_next/static. Next serves /public with
        // `max-age=0`, which CloudFront's cache behaviour for /_img/* would
        // honour — caching nothing.
        source: "/_img/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
    ];
  },
};

export default nextConfig;
