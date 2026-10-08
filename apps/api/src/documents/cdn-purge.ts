import { CloudFrontClient, CreateInvalidationCommand } from "@aws-sdk/client-cloudfront";
import { Logger } from "@nestjs/common";
import { cdnConfig, cdnPath } from "./cdn-signer";

/**
 * Clear a deleted file's copy from the recordings CDN's edge caches.
 *
 * WHEN, and why only then. Deleting the S3 object does not touch the edges,
 * which keep their copy for up to the cache TTL (about a day). That copy can
 * only be reached with a signed URL issued BEFORE the deletion — the API stops
 * signing once the file is gone, and a signed URL lives 3 hours — so for a
 * routine retention purge the exposure is nothing worth paying for. For a
 * DELIBERATE removal (wrong video, a child who should not be shown, a family's
 * request) three hours is too long, so those paths call this.
 *
 * NEVER blocks or fails the removal: the S3 delete is what the platform
 * promised, and an edge that keeps a copy for a few hours is the smaller fault.
 * The OUTCOME is returned so the caller can put it in the audit row — "done",
 * "failed" (logged at ERROR, naming the key) or "off" (no CDN configured) —
 * rather than a removal that claims a purge nobody checked.
 */
export type CdnPurgeOutcome = "done" | "failed" | "off";

type Send = (distributionId: string, paths: string[], callerReference: string) => Promise<void>;

const PURGE_TIMEOUT_MS = 5_000;
const log = new Logger("CdnPurge");
let client: CloudFrontClient | null = null;

const defaultSend: Send = async (distributionId, paths, callerReference) => {
  // CloudFront's API is global; the region only picks the signing endpoint.
  client ??= new CloudFrontClient({ region: "us-east-1" });
  await client.send(
    new CreateInvalidationCommand({
      DistributionId: distributionId,
      InvalidationBatch: { CallerReference: callerReference, Paths: { Quantity: paths.length, Items: paths } },
    }),
    { abortSignal: AbortSignal.timeout(PURGE_TIMEOUT_MS) },
  );
};

let send: Send = defaultSend;

/** Test hook — replaces the network call. */
export function setCdnPurgeSenderForTests(fn: Send | null): void {
  send = fn ?? defaultSend;
}

export async function purgeFromCdn(keys: string[]): Promise<CdnPurgeOutcome> {
  const cfg = cdnConfig();
  if (!cfg) return "off";
  const paths = [...new Set(keys.filter(Boolean).map(cdnPath))];
  if (paths.length === 0) return "done";
  try {
    // One invalidation for the batch; the reference only has to be unique per
    // request, and a retry with the same one is treated by CloudFront as the
    // same request rather than a second charge.
    await send(cfg.distributionId, paths, `purge-${Date.now()}-${paths[0]}`.slice(0, 128));
    return "done";
  } catch (e) {
    log.error(`CDN purge failed for ${paths.join(", ")} — the edge may serve it to an existing signed link for up to 3 hours: ${(e as Error).message}`);
    return "failed";
  }
}
