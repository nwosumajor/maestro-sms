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
 *   connect-src <storage>      — every upload PUTs the bytes straight to object
 *                                storage on a presigned URL (FileAttach, the
 *                                Vault, submissions, recordings). connect-src
 *                                was 'self' only, so the browser refused EVERY
 *                                upload in production with a bare "Failed to
 *                                fetch" — the media-src defect again, on its
 *                                sibling directive, and invisible locally for
 *                                the same reason (the stub is same-origin).
 *                                Unlike img/media this is NOT `https:`:
 *                                connect-src is the directive that stops an
 *                                injected script POSTing data anywhere, so it
 *                                names the ONE storage origin the server signs
 *                                for (STORAGE_UPLOAD_ORIGINS, set from
 *                                S3_ENDPOINT / the bucket host by the deploy).
 */
export function storageOrigins(raw: string | undefined): string[] {
  const out: string[] = [];
  for (const part of (raw ?? "").split(",")) {
    const s = part.trim();
    if (!s) continue;
    try {
      const u = new URL(s);
      const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
      // SECURITY: an origin only — never a scheme-wide source or a wildcard,
      // and plain http only for a local endpoint.
      if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) continue;
      if (u.hostname.includes("*")) continue;
      if (!out.includes(u.origin)) out.push(u.origin);
    } catch {
      // Not a URL: ignored rather than written into the header verbatim.
    }
  }
  return out;
}

export function policy(
  nonce: string,
  uploadOrigins: string[] = storageOrigins(process.env.STORAGE_UPLOAD_ORIGINS),
): string {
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

    ["connect-src 'self' ws: wss:", ...uploadOrigins].join(" "),
    "frame-src 'self' https:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join("; ");
}
