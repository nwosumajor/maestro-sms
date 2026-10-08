/**
 * The page policy must let a lesson recording PLAY.
 *
 * A recording is a <video> whose src is another origin — a presigned S3 URL, or
 * a signed CloudFront URL once the recordings CDN is on. The policy had no
 * media-src, so video fell back to `default-src 'self'` and the browser refused
 * every recording in production. Locally the stub storage serves video
 * same-origin, which is why no screen ever showed it. This drives the REAL
 * policy function the middleware sends.
 */
import { policy } from "@/lib/content-security-policy";

const directive = (csp: string, name: string) =>
  csp
    .split(";")
    .map((d) => d.trim())
    .find((d) => d.startsWith(`${name} `));

describe("a recording the page would not play", () => {
  const csp = policy("nonce123");

  it("declares media-src, so video does not fall back to default-src 'self'", () => {
    expect(directive(csp, "media-src")).toBeDefined();
  });

  it("admits a signed URL on another https origin (S3 or the recordings CDN)", () => {
    const media = directive(csp, "media-src")!.split(/\s+/);
    expect(media).toContain("https:");
    expect(media).toContain("'self'");
  });

  it("does not widen anything else: scripts stay nonce + strict-dynamic", () => {
    expect(directive(csp, "script-src")).toMatch(/'nonce-nonce123'.*'strict-dynamic'/);
    expect(directive(csp, "default-src")).toBe("default-src 'self'");
  });
});
