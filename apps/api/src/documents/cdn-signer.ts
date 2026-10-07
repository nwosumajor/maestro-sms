import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { envOrNull } from "../common/env";

/**
 * CloudFront SIGNED URLs for lesson recordings (`infrastructure/terraform/
 * cdn-recordings.tf`).
 *
 * A recording used to stream straight out of S3, so every re-watch paid S3's
 * full internet egress from one region. With the CDN configured, the API signs
 * a CloudFront URL instead — after exactly the same access check — and the edge
 * caches one copy that every signed viewer of that file shares (the cache key
 * ignores the signature query string).
 *
 * Canned policy: the URL and an expiry, signed RSA-SHA1 with the private half of
 * the key group CloudFront trusts, base64 with CloudFront's own URL-safe
 * substitutions (`+`→`-`, `=`→`_`, `/`→`~`). Off when nothing is configured;
 * REFUSES TO BOOT when only part of it is, because a half-configured CDN signs
 * URLs CloudFront then rejects — every recording "broken", nothing logged.
 */
const VARS = ["CDN_RECORDINGS_DOMAIN", "CDN_KEY_PAIR_ID", "CDN_PRIVATE_KEY"] as const;

export type CdnConfig = { domain: string; keyPairId: string; key: KeyObject };

let cached: CdnConfig | null | undefined;

export function cdnConfig(): CdnConfig | null {
  if (cached !== undefined) return cached;
  const vals = VARS.map((v) => envOrNull(v));
  if (vals.every((v) => v === null)) return (cached = null);
  const missing = VARS.filter((_, i) => vals[i] === null);
  if (missing.length) {
    throw new Error(
      `The recordings CDN is half-configured: ${missing.join(", ")} not set. Set all of ` +
        `${VARS.join(", ")} or none — a partial setup signs URLs CloudFront rejects.`,
    );
  }
  const [domain, keyPairId, pem] = vals as string[];
  let key: KeyObject;
  try {
    // A PEM passed through an env var often arrives with literal "\n".
    key = createPrivateKey(pem.includes("-----BEGIN") ? pem.replace(/\\n/g, "\n") : Buffer.from(pem, "base64"));
  } catch (e) {
    throw new Error(`CDN_PRIVATE_KEY is not a usable private key: ${(e as Error).message}`);
  }
  return (cached = { domain: domain.replace(/^https?:\/\//, "").replace(/\/+$/, ""), keyPairId, key });
}

/** Called at boot (main.ts) so a half-configured CDN fails the deploy. */
export function assertCdnConfigured(): void {
  cdnConfig();
}

/** Test hook — clears the cached configuration. */
export function resetCdnConfigForTests(): void {
  cached = undefined;
}

const cfBase64 = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/=/g, "_").replace(/\//g, "~");

/** A signed CloudFront URL for one object key, valid for `ttlSeconds`. */
export function signCdnUrl(cfg: CdnConfig, key: string, ttlSeconds: number, now = Date.now()): string {
  const path = key.split("/").map(encodeURIComponent).join("/");
  const url = `https://${cfg.domain}/${path}`;
  const expires = Math.floor(now / 1000) + ttlSeconds;
  const policy = JSON.stringify({ Statement: [{ Resource: url, Condition: { DateLessThan: { "AWS:EpochTime": expires } } }] });
  const signature = createSign("RSA-SHA1").update(policy).sign(cfg.key);
  return `${url}?Expires=${expires}&Signature=${cfBase64(signature)}&Key-Pair-Id=${encodeURIComponent(cfg.keyPairId)}`;
}
