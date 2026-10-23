// =============================================================================
// Document Vault — storage provider contract + default stub
// =============================================================================
// Bytes live in object storage (S3 / Cloudflare R2). The provider issues short-
// lived PRESIGNED URLs so the browser uploads/downloads DIRECTLY to/from storage
// — the API server never streams file bytes. Same pluggable-provider shape as the
// integrity embeddings + notification channels.
// =============================================================================

import { Injectable, Logger } from "@nestjs/common";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { inlineOp, signStorageUrl, uploadOp, type InlineType, type StorageOp } from "./local-storage-signing";

/** A size a presign can sign: a whole number of bytes, at least one. A caller
 *  that reaches here without one has skipped its own ceiling check. */
export function assertSignableSize(sizeBytes: number): void {
  if (!Number.isInteger(sizeBytes) || sizeBytes < 1) {
    throw new Error(`presignUpload needs the file's exact size in bytes (got ${String(sizeBytes)})`);
  }
}

/** Injection token for the storage backend (default: StubStorageProvider). */
export const STORAGE_PROVIDER = Symbol("STORAGE_PROVIDER");

export interface PresignResult {
  url: string;
  expiresInSeconds: number;
}

export interface StorageProvider {
  /**
   * A presigned PUT URL the client uploads the file to — for EXACTLY
   * `sizeBytes` bytes.
   *
   * THE SIZE IS SIGNED. A presigned PUT used to sign only `host`, so the object
   * behind a key could be up to 5 GB whatever the presign had checked; the read
   * side was bounded later (`download`'s cap) but the bucket still took and
   * billed the bytes. With the size in the signature, storage itself refuses
   * any other length — measured against a SigV4-validating server: 99, 101 and
   * 50,000 bytes all 403 against a 100-byte grant. The caller must have checked
   * `sizeBytes` against its feature's ceiling FIRST; the signature then makes
   * that check the truth. A browser sets Content-Length from the File itself,
   * so no client sends it by hand.
   */
  presignUpload(args: { key: string; contentType: string; sizeBytes: number }): Promise<PresignResult>;
  /**
   * A presigned GET URL the client downloads the file from.
   *
   * ATTACHMENT BY DEFAULT, and served as a byte stream. A presigned PUT does
   * NOT sign the Content-Type — verified against the SDK: only `host` appears in
   * X-Amz-SignedHeaders — so the BROWSER chooses what type the object is stored
   * as, and a file uploaded as `text/html` would otherwise be served as a page
   * from the bucket's own domain.
   *
   * `inline` is THE TYPE the server is willing to vouch for, not a boolean — an
   * object may be served inline only where the server has established what its
   * bytes actually are. The school logo (validated on upload, rendered in an
   * <img>) and a lesson PDF (magic-byte checked when the upload is confirmed)
   * are the two cases. It is not an option for a file whose type is still only
   * the uploader's claim.
   */
  presignDownload(args: { key: string; filename?: string; inline?: InlineType }): Promise<PresignResult>;
  /** Server-side upload of raw bytes (for small assets the API handles itself,
   *  e.g. a school logo the server must later embed into a generated PDF). */
  upload(args: { key: string; body: Buffer; contentType: string }): Promise<void>;
  /**
   * Server-side download of raw bytes (null if the object is absent), reading AT
   * MOST `maxBytes + 1` of them.
   *
   * THE CAP IS REQUIRED, and it is a RANGED read, not a check afterwards
   * (findings F12/F13). A presigned PUT does not bind the size of what is
   * written, so the object behind a key can be up to 5 GB whatever the presign
   * was told — and the confirms used to read the whole object into one Buffer
   * and only then compare it with the limit, so one token holder could crash a
   * shared API task for every school. A result LONGER than `maxBytes` means the
   * object is too large; its bytes beyond that were never read.
   */
  download(key: string, maxBytes: number): Promise<Buffer | null>;
  /**
   * The object's size and FIRST `bytes` bytes, without reading the rest — null
   * if absent. For checking a LARGE upload (a 1.5 GB lesson video): `download`
   * holds the whole object in one Buffer, which on a Fargate task is an
   * out-of-memory crash waiting for the first big file.
   */
  head(key: string, bytes: number): Promise<{ size: number; first: Buffer } | null>;
  /**
   * Is there actually an object at this key?
   *
   * Needed because a presigned PUT happens between the browser and the bucket,
   * where the API cannot see it. Confirming an upload without asking this means
   * telling a family their child's report card is ready when the bytes may
   * never have arrived. A HEAD, not a GET: the answer is one bit and these can
   * be large.
   */
  exists(key: string): Promise<boolean>;
  /** Remove the stored object (best-effort cleanup on document delete). */
  delete(key: string): Promise<void>;
  /**
   * Copy an object to a new key INSIDE storage — the bytes never pass through
   * the API, so a 1.5 GB lesson video costs no memory. false if the source is
   * absent. How a LARGE upload is sealed (F73): copy first, then check the copy.
   */
  copy(args: { from: string; to: string; contentType: string }): Promise<boolean>;
}

/**
 * Default provider for local/dev: returns deterministic placeholder URLs WITHOUT
 * contacting any bucket (there is no S3/R2 here). It exercises the full metadata
 * + access-control flow; production binds an S3/R2 presigner to STORAGE_PROVIDER.
 */
@Injectable()
export class StubStorageProvider implements StorageProvider {
  private readonly logger = new Logger("Storage");
  private readonly ttl = 900;

  /**
   * A URL that actually RESOLVES.
   *
   * These used to point at `https://storage.local/...`, which goes nowhere — so
   * the one path a parent actually walks, browser → bucket, could not be
   * exercised outside production. They now point back at this API, where
   * LocalStorageController serves them against the same temp directory the
   * server-side upload/download below already use. Signed and expiring, because
   * it is an unauthenticated write endpoint; see that file for the rest.
   *
   * LOCAL_STORAGE_BASE_URL lets a browser reach it when the API is not on the
   * same origin. Behind the local nginx it is a same-origin path and needs no
   * setting at all.
   */
  async presignUpload({ key, contentType, sizeBytes }: { key: string; contentType: string; sizeBytes: number }): Promise<PresignResult> {
    assertSignableSize(sizeBytes);
    this.logger.log(`[stub] presign PUT ${key} (${sizeBytes} bytes)`);
    // THE CEILING RIDES THE SIGNATURE, like the inline type on the way back.
    // A lesson recording and a birth certificate are three orders of magnitude
    // apart, and the door that receives the bytes used to know about one of
    // them — so it refused every recording at the document cap. The op says
    // which ceiling was granted and cannot be edited into the other.
    return { url: this.signedUrl(key, uploadOp(contentType), sizeBytes), expiresInSeconds: this.ttl };
  }

  /**
   * Write a request stream straight to disk, refusing past `limit`.
   *
   * A recording is up to 1.5 GB and the buffered path held the whole body in
   * one `Buffer` before writing it — fine for a 10 MB document, an OOM waiting
   * for the first teacher who attaches a double lesson. Only the local stub
   * ever sees these bytes (in cloud the browser PUTs straight to the bucket),
   * but a development stack that dies rather than refusing teaches the wrong
   * thing about the feature.
   *
   * Returns the byte count, or null when the cap was passed — in which case the
   * partial file is REMOVED, because a half-written object that `exists()` would
   * vouch for is worse than none.
   */
  async uploadStream(key: string, stream: AsyncIterable<Buffer>, limit: number): Promise<number | null> {
    const file = this.pathFor(key);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const handle = await fs.open(file, "w");
    let size = 0;
    try {
      for await (const chunk of stream) {
        size += chunk.length;
        if (size > limit) {
          await handle.close();
          await fs.rm(file, { force: true });
          return null;
        }
        await handle.write(chunk);
      }
      await handle.close();
    } catch (err) {
      await handle.close().catch(() => undefined);
      await fs.rm(file, { force: true });
      throw err;
    }
    this.logger.log(`[stub] upload ${key} (${size} bytes, streamed)`);
    return size;
  }

  async presignDownload({ key, filename, inline }: { key: string; filename?: string; inline?: InlineType }): Promise<PresignResult> {
    this.logger.log(`[stub] presign GET ${key}`);
    const name = filename ? `&filename=${encodeURIComponent(filename)}` : "";
    // The operation is part of the SIGNATURE, so "serve this inline" — and AS
    // WHAT — cannot be switched on by editing the URL; it has to have been
    // granted.
    return { url: `${this.signedUrl(key, inline ? inlineOp(inline) : "get")}${name}`, expiresInSeconds: this.ttl };
  }

  private signedUrl(key: string, op: StorageOp, size?: number): string {
    const { sig, exp } = signStorageUrl(key, op, this.ttl, size);
    const base = process.env.LOCAL_STORAGE_BASE_URL ?? "";
    return `${base}/local-storage/${key}?exp=${exp}&sig=${sig}${size === undefined ? "" : `&size=${size}`}`;
  }

  // The stub is filesystem-backed so server-side upload/download (e.g. embedding a
  // school logo into a generated PDF) works end-to-end locally.
  // LOCAL_STORAGE_DIR, because a TEMP DIR INSIDE THE CONTAINER IS NOT STORAGE:
  // every `docker compose up --build` recreated the backend and silently emptied
  // it, so each report card, upload, logo and material that survived in the
  // database 404'd on download ("File not found in storage") — the local stack's
  // downloads broke on every rebuild. Compose mounts a named volume here.
  private readonly root = process.env.LOCAL_STORAGE_DIR || path.join(os.tmpdir(), "sms-storage");
  private pathFor(key: string): string {
    // Contain the key within root (no traversal), preserving its folder structure.
    const safe = key.replace(/\.\./g, "").replace(/^\/+/, "");
    return path.join(this.root, safe);
  }

  async upload({ key, body }: { key: string; body: Buffer; contentType: string }): Promise<void> {
    const file = this.pathFor(key);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, body);
    this.logger.log(`[stub] upload ${key} (${body.length} bytes)`);
  }

  async download(key: string, maxBytes: number): Promise<Buffer | null> {
    let fh: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      fh = await fs.open(this.pathFor(key), "r");
      const { size } = await fh.stat();
      const buf = Buffer.alloc(Math.min(size, maxBytes + 1));
      await fh.read(buf, 0, buf.length, 0);
      return buf;
    } catch {
      return null;
    } finally {
      await fh?.close();
    }
  }

  async head(key: string, bytes: number): Promise<{ size: number; first: Buffer } | null> {
    let fh: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      fh = await fs.open(this.pathFor(key), "r");
      const { size } = await fh.stat();
      const first = Buffer.alloc(Math.min(bytes, size));
      await fh.read(first, 0, first.length, 0);
      return { size, first };
    } catch {
      return null;
    } finally {
      await fh?.close();
    }
  }

  async exists(key: string): Promise<boolean> {
    // The stub never receives a presigned PUT — nothing writes to
    // storage.local — so a document uploaded "through" the stub's presigned URL
    // genuinely has no bytes, and saying so is the honest answer rather than an
    // inconvenient one.
    try {
      const st = await fs.stat(this.pathFor(key));
      return st.isFile() && st.size > 0;
    } catch {
      return false;
    }
  }

  async copy({ from, to }: { from: string; to: string; contentType: string }): Promise<boolean> {
    const dest = this.pathFor(to);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    try {
      await fs.copyFile(this.pathFor(from), dest);
      this.logger.log(`[stub] copy ${from} -> ${to}`);
      return true;
    } catch {
      return false;
    }
  }

  async delete(key: string): Promise<void> {
    this.logger.log(`[stub] delete ${key}`);
    await fs.unlink(this.pathFor(key)).catch(() => undefined);
  }
}
