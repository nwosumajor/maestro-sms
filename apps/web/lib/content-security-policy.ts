import { THEME_SCRIPT_CSP_HASH } from "@/lib/theme-script";

/**
 * The page policy.
 *
 * `strict-dynamic` with a per-request nonce is what makes this worth having:
 * Next injects an inline bootstrap that then loads the rest, so the bootstrap
 * carries the nonce and the chunks it pulls in are trusted transitively. Without
 * a nonce the only way to keep the app working would be 'unsafe-inline', which
 * permits precisely what script-src exists to stop.
 *
 * The rest is what the app genuinely needs, and no more:
 *   style-src 'unsafe-inline'  — Next and next/font emit inline styles; there is
 *                                no nonce path for them in this version.
 *   img-src https: data: blob: — school logos are served from object storage on
 *                                a presigned URL, and the platform mark is a data URI.
 *   media-src https: blob:     — lesson RECORDINGS play in a <video> from object
 *                                storage (a presigned S3 URL) or the recordings
 *                                CDN (a signed CloudFront URL) — another origin.
 *                                There was no media-src, so video fell back to
 *                                default-src 'self' and EVERY recording was
 *                                refused in production; locally the stub serves
 *                                video same-origin, which is why nothing saw it.
 *                                Like img-src, `https:` rather than a host: the
 *                                URL is short-lived and signed, which is the
 *                                control, and the bucket/CDN host is a deploy
 *                                detail the web tier is not told.
 *   frame-src https:           — lesson VIDEO embeds, already host-allowlisted
 *                                server-side (youtube-nocookie / vimeo).
 *   connect-src ws: wss:       — the live game/watch socket, which in local dev
 *                                is a different origin (NEXT_PUBLIC_WS_URL).
 */
export function policy(nonce: string): string {
  return [
    "default-src 'self'",
    // The theme bootstrap is inline, blocking and must run before paint, so it
    // is admitted by HASH — 'self' does not cover inline code and nothing has
    // injected it. Hashes still apply under 'strict-dynamic'; host allowlists
    // do not, which is the point of it.
    `script-src 'self' 'nonce-${nonce}' '${THEME_SCRIPT_CSP_HASH}' 'strict-dynamic'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    "media-src 'self' blob: https:",

    "connect-src 'self' ws: wss:",
    "frame-src 'self' https:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join("; ");
}
