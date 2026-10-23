import { BadRequestException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { ACCEPTED_UPLOAD_TYPES, MAX_UPLOAD_BYTES, type AcceptedUploadType } from "@sms/types";
import type { StorageProvider } from "./storage.provider";
import { sniffUploadType } from "./sniff-upload";

/**
 * AN UPLOAD IS A CLAIM UNTIL THE SERVER LOOKS AT THE BYTES.
 *
 * A presigned PUT goes browser → bucket, so `confirm` is the only moment the
 * API can check anything, and three facts are settled there and nowhere
 * earlier:
 *   - the bytes ARRIVED (a failed PUT otherwise still reads "attached", and the
 *     reader is refused by storage later);
 *   - they FIT (the presign's size is a number the caller sent);
 *   - they are the TYPE claimed (magic bytes, not the file name or the claim).
 *
 * The LMS material and recording confirms did this by hand; discipline
 * evidence did not do it at all, so a failed or disguised upload was recorded
 * as evidence. This is the one definition for the attachment features —
 * approval-request attachments and discipline evidence — so a third does not
 * get written with one of the three checks missing.
 *
 * Returns the SNIFFED type (what the file is), its size and a SHA-256, which an
 * approval records so the trail names the exact document that was approved.
 * Each refusal names the way out; nothing is recorded, so the caller can retry.
 */
export async function verifyUploadedFile(
  storage: StorageProvider,
  key: string,
  opts: { maxBytes?: number; accept?: readonly AcceptedUploadType[] } = {},
): Promise<{ contentType: AcceptedUploadType; sizeBytes: number; sha256: string }> {
  const { bytes: _bytes, ...verified } = await inspectUpload(storage, key, opts);
  return verified;
}

/**
 * THE CONFIRM OF A PRESIGNED UPLOAD: check the bytes, then SEAL them (F73) and
 * return the key to record — never the uploader's own key, which their presign
 * can still overwrite for fifteen minutes after this check. F73 was applied to
 * supplied documents only, and the four confirms that used `verifyUploadedFile`
 * (approval attachments, discipline evidence, task hand-ins, proof of payment)
 * kept recording the uploader's key: a fee approver opening the teller slip
 * before the second signature could be handed different bytes from the ones the
 * server sniffed and fingerprinted. `verifyUploadedFile` alone is now only for a
 * file this request did not upload (the gate `every-confirm-seals` pins it).
 */
export async function verifyAndSealUpload(
  storage: StorageProvider,
  key: string,
  opts: { maxBytes?: number; accept?: readonly AcceptedUploadType[] } = {},
): Promise<{ key: string; contentType: AcceptedUploadType; sizeBytes: number; sha256: string }> {
  const { bytes, ...verified } = await inspectUpload(storage, key, opts);
  return { key: await sealUpload(storage, key, bytes, verified.contentType), ...verified };
}

async function inspectUpload(
  storage: StorageProvider,
  key: string,
  opts: { maxBytes?: number; accept?: readonly AcceptedUploadType[] },
): Promise<{ bytes: Buffer; contentType: AcceptedUploadType; sizeBytes: number; sha256: string }> {
  const maxBytes = opts.maxBytes ?? MAX_UPLOAD_BYTES;
  const accept = opts.accept ?? ACCEPTED_UPLOAD_TYPES;
  // AT MOST maxBytes + 1 are read (F13): the presign checked only the size the
  // caller CLAIMED, and the bucket bound nothing, so reading the whole object
  // first let any uploader crash a shared API task. The real size, for the
  // refusal, comes from a ranged head — never from buffering the object.
  const bytes = await storage.download(key, maxBytes);
  if (!bytes || bytes.length === 0) {
    throw new BadRequestException("The file has not arrived. Please choose it again.");
  }
  if (bytes.length > maxBytes) {
    const size = (await storage.head(key, 1))?.size ?? bytes.length;
    throw new BadRequestException(
      `That file is ${(size / 1024 / 1024).toFixed(1)} MB. The limit is ${maxBytes / 1024 / 1024} MB.`,
    );
  }
  const sniffed = sniffUploadType(bytes);
  if (!sniffed || !(accept as readonly string[]).includes(sniffed)) {
    throw new BadRequestException(`That file is not a ${describe(accept)}. Please choose a ${describe(accept)}.`);
  }
  return {
    bytes,
    contentType: sniffed as AcceptedUploadType,
    sizeBytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

/** The size a caller CLAIMS at presign, refused there so a too-large file is
 *  not uploaded only to be refused at confirm. The bytes are checked again. */
export function assertClaimedUpload(
  input: { contentType: string; sizeBytes?: number },
  opts: { maxBytes?: number; accept?: readonly AcceptedUploadType[] } = {},
): void {
  const maxBytes = opts.maxBytes ?? MAX_UPLOAD_BYTES;
  const accept = opts.accept ?? ACCEPTED_UPLOAD_TYPES;
  const base = input.contentType.split(";")[0].trim().toLowerCase();
  if (!(accept as readonly string[]).includes(base)) {
    throw new BadRequestException(`Please choose a ${describe(accept)}.`);
  }
  if (input.sizeBytes !== undefined && input.sizeBytes > maxBytes) {
    throw new BadRequestException(
      `That file is ${(input.sizeBytes / 1024 / 1024).toFixed(1)} MB. The limit is ${maxBytes / 1024 / 1024} MB.`,
    );
  }
}

/** A storage-safe file-name segment. */
export function safeFileSegment(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "file";
}

function describe(accept: readonly string[]): string {
  const names = accept.map((t) => (t === "application/pdf" ? "PDF" : t === "image/jpeg" ? "JPEG photo" : t === "image/png" ? "PNG image" : t));
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

/**
 * The same three checks for a LARGE file (a lesson video, up to 1.5 GB) WITHOUT
 * reading it whole: its size and its first bytes come from `storage.head`. The
 * buffered `verifyUploadedFile` would hold the entire object in memory — a
 * crash on a Fargate task for the first big upload. No hash: hashing 1.5 GB to
 * record a fingerprint nothing compares is a cost with no reader.
 */
export async function verifyLargeUpload(
  storage: StorageProvider,
  key: string,
  opts: { maxBytes: number; accept: "video/mp4"; tooLarge: (bytes: number) => string; wrongType: string; missing: string },
): Promise<{ contentType: "video/mp4"; sizeBytes: number }> {
  // 64 bytes covers every signature the sniffer knows (an MP4's `ftyp` box
  // sits at offset 4).
  const h = await storage.head(key, 64);
  if (!h || h.size === 0) throw new BadRequestException(opts.missing);
  if (h.size > opts.maxBytes) throw new BadRequestException(opts.tooLarge(h.size));
  if (sniffUploadType(h.first) !== opts.accept) throw new BadRequestException(opts.wrongType);
  return { contentType: opts.accept, sizeBytes: h.size };
}

/**
 * SEAL A LARGE UPLOAD — a lesson video or a recording, up to 1.5 GB — without
 * reading it into memory (F73). `sealUpload` rewrites the checked bytes, which
 * a video cannot afford, so videos were left on the uploader's key: writable by
 * the upload link for fifteen minutes after the check, and served to pupils.
 *
 * The ORDER is the point: COPY first (inside storage, the bytes never touch the
 * API), then check the COPY, which no upload link names. Checking first and
 * copying after would seal whatever was written between the two. A copy that
 * fails the check is removed; the uploader's key goes once the copy is good.
 */
export async function sealLargeUpload(
  storage: StorageProvider,
  key: string,
  opts: { maxBytes: number; accept: "video/mp4"; tooLarge: (bytes: number) => string; wrongType: string; missing: string },
): Promise<{ key: string; contentType: "video/mp4"; sizeBytes: number }> {
  const sealed = `${key}.sealed`;
  if (!(await storage.copy({ from: key, to: sealed, contentType: opts.accept }))) throw new BadRequestException(opts.missing);
  let verified: { contentType: "video/mp4"; sizeBytes: number };
  try {
    verified = await verifyLargeUpload(storage, sealed, opts);
  } catch (e) {
    await storage.delete(sealed).catch(() => undefined);
    throw e;
  }
  await storage.delete(key).catch(() => undefined);
  return { key: sealed, ...verified };
}

/**
 * WRITE THE CHECKED BYTES WHERE ONLY THE SERVER CAN WRITE (finding F73).
 *
 * A presigned PUT stays valid for its whole TTL — fifteen minutes — after the
 * confirm has looked at the bytes, and nothing can revoke it. So the object a
 * confirm sniffed as a PDF could be overwritten a minute later with anything,
 * and staff would download the replacement under the school's name. The
 * remedy is not a check but a MOVE: the bytes the server just inspected are
 * written by the server to a key no presign was ever minted for, the row
 * points there, and the uploader's key is removed. A later PUT to the old key
 * lands on an object nothing refers to.
 *
 * Returns the new key. The original is deleted best-effort — if that fails the
 * object is orphaned, never served.
 */
export async function sealUpload(
  storage: StorageProvider,
  key: string,
  bytes: Buffer,
  contentType: string,
): Promise<string> {
  const sealed = `${key}.sealed`;
  await storage.upload({ key: sealed, body: bytes, contentType });
  await storage.delete(key).catch(() => undefined);
  return sealed;
}
