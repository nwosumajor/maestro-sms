/**
 * Recordings served from CloudFront through SIGNED URLs.
 *
 * The signature is verified here with the PUBLIC half of a freshly generated
 * key pair — the check CloudFront makes — over the exact canned policy, so a
 * wrong algorithm, a wrong policy shape or a wrong encoding fails, rather than
 * a test that only checks a URL looks plausible.
 */
import { createVerify, generateKeyPairSync } from "node:crypto";
import { assertCdnConfigured, cdnConfig, resetCdnConfigForTests, signCdnUrl } from "../../src/documents/cdn-signer";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const VARS = ["CDN_RECORDINGS_DOMAIN", "CDN_KEY_PAIR_ID", "CDN_PRIVATE_KEY", "CDN_DISTRIBUTION_ID"];

function setEnv(v: Partial<Record<(typeof VARS)[number], string>>) {
  for (const k of VARS) delete process.env[k];
  Object.assign(process.env, v);
  resetCdnConfigForTests();
}
afterEach(() => setEnv({}));

const fromCf = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "=").replace(/~/g, "/"), "base64");

describe("recordings from the edge", () => {
  it("is OFF when nothing is configured — playback keeps presigned S3 URLs", () => {
    setEnv({});
    expect(cdnConfig()).toBeNull();
  });

  it("refuses to boot HALF-configured, naming what is missing", () => {
    setEnv({ CDN_RECORDINGS_DOMAIN: "d1.cloudfront.net", CDN_KEY_PAIR_ID: "K123", CDN_DISTRIBUTION_ID: "E1" });
    expect(() => assertCdnConfigured()).toThrow(/CDN_PRIVATE_KEY/);
    // …and without the distribution a removal could not clear the edge.
    setEnv({ CDN_RECORDINGS_DOMAIN: "d1.cloudfront.net", CDN_KEY_PAIR_ID: "K123", CDN_PRIVATE_KEY: PEM });
    expect(() => assertCdnConfigured()).toThrow(/CDN_DISTRIBUTION_ID/);
  });

  it("refuses a private key it cannot use", () => {
    setEnv({ CDN_RECORDINGS_DOMAIN: "d1.cloudfront.net", CDN_KEY_PAIR_ID: "K123", CDN_DISTRIBUTION_ID: "E1", CDN_PRIVATE_KEY: "-----BEGIN RSA PRIVATE KEY-----\nnope\n-----END RSA PRIVATE KEY-----" });
    expect(() => assertCdnConfigured()).toThrow(/not a usable private key/);
  });

  it("signs a URL CloudFront's public key verifies, with the expiry and key id", () => {
    // Env-var PEMs often arrive with literal \n — accepted.
    setEnv({ CDN_RECORDINGS_DOMAIN: "https://d1.cloudfront.net/", CDN_KEY_PAIR_ID: "K2ABC", CDN_DISTRIBUTION_ID: "E1", CDN_PRIVATE_KEY: PEM.replace(/\n/g, "\\n") });
    const cfg = cdnConfig()!;
    const now = Date.UTC(2026, 9, 7, 12, 0, 0);
    const key = "lms/school-1/live-abc/1700000000_Maths lesson.mp4";
    const signed = new URL(signCdnUrl(cfg, key, 3600, now));
    expect(signed.origin).toBe("https://d1.cloudfront.net");
    expect(signed.pathname).toBe("/lms/school-1/live-abc/1700000000_Maths%20lesson.mp4");
    const expires = Number(signed.searchParams.get("Expires"));
    expect(expires).toBe(now / 1000 + 3600);
    expect(signed.searchParams.get("Key-Pair-Id")).toBe("K2ABC");
    const sig = signed.searchParams.get("Signature")!;
    expect(sig).not.toMatch(/[+=/]/); // CloudFront's URL-safe alphabet
    const resource = `${signed.origin}${signed.pathname}`;
    const policy = JSON.stringify({ Statement: [{ Resource: resource, Condition: { DateLessThan: { "AWS:EpochTime": expires } } }] });
    expect(createVerify("RSA-SHA1").update(policy).verify(publicKey, fromCf(sig))).toBe(true);
    // A tampered expiry no longer verifies.
    const forged = policy.replace(String(expires), String(expires + 86400));
    expect(createVerify("RSA-SHA1").update(forged).verify(publicKey, fromCf(sig))).toBe(false);
  });
});
