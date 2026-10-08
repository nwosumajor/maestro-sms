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
  const maxBytes = opts.maxBytes ?? MAX_UPLOAD_BYTES;
  const accept = opts.accept ?? ACCEPTED_UPLOAD_TYPES;
  const bytes = await storage.download(key);
  if (!bytes || bytes.length === 0) {
    throw new BadRequestException("The file has not arrived. Please choose it again.");
  }
  if (bytes.length > maxBytes) {
    throw new BadRequestException(
      `That file is ${(bytes.length / 1024 / 1024).toFixed(1)} MB. The limit is ${maxBytes / 1024 / 1024} MB.`,
    );
  }
  const sniffed = sniffUploadType(bytes);
  if (!sniffed || !(accept as readonly string[]).includes(sniffed)) {
    throw new BadRequestException(`That file is not a ${describe(accept)}. Please choose a ${describe(accept)}.`);
  }
  return {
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
