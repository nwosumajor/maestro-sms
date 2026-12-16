/**
 * The page policy must let an upload LEAVE.
 *
 * Every upload PUTs the bytes straight to object storage on a presigned URL.
 * connect-src was 'self' only, so the browser refused every one in production
 * with a bare "Failed to fetch" (reported on the refund slip). Locally the
 * stub storage is same-origin, which is why no screen showed it. This drives
 * the REAL policy function the middleware sends, and the parser that reads
 * the deploy's STORAGE_UPLOAD_ORIGINS.
 */
import { policy, storageOrigins } from "@/lib/content-security-policy";

const connect = (csp: string) =>
  csp
    .split(";")
    .map((d) => d.trim())
    .find((d) => d.startsWith("connect-src "))!
    .split(/\s+/)
    .slice(1);

const R2 = "https://abc123.r2.cloudflarestorage.com";

describe("an upload the page would refuse", () => {
  it("admits the configured storage origin in connect-src", () => {
    expect(connect(policy("n", storageOrigins(R2)))).toContain(R2);
  });

  it("reads the deploy's variable when no origins are passed", () => {
    const prev = process.env.STORAGE_UPLOAD_ORIGINS;
    process.env.STORAGE_UPLOAD_ORIGINS = R2;
    try {
      expect(connect(policy("n"))).toContain(R2);
    } finally {
      if (prev === undefined) delete process.env.STORAGE_UPLOAD_ORIGINS;
      else process.env.STORAGE_UPLOAD_ORIGINS = prev;
    }
  });

  it("names an ORIGIN, never a whole scheme: connect-src is the exfiltration control", () => {
    const sources = connect(policy("n", storageOrigins(R2)));
    expect(sources).not.toContain("https:");
    expect(sources).not.toContain("*");
    expect(sources).toEqual(["'self'", "ws:", "wss:", R2]);
  });

  it("reduces a URL with a path to its origin, and drops what is not one", () => {
    expect(
      storageOrigins(
        `${R2}/maestro-documents, http://evil.example, https://*.r2.cloudflarestorage.com, not a url, ,http://localhost:9000`,
      ),
    ).toEqual([R2, "http://localhost:9000"]);
  });

  it("with nothing configured stays as strict as before", () => {
    expect(connect(policy("n", storageOrigins(undefined)))).toEqual(["'self'", "ws:", "wss:"]);
    expect(connect(policy("n", storageOrigins("")))).toEqual(["'self'", "ws:", "wss:"]);
  });
});
