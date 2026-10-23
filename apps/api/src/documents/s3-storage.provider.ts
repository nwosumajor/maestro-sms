// =============================================================================
// Document Vault — S3 / R2 presigning storage provider (production)
// =============================================================================
// Issues short-lived presigned PUT/GET URLs so the browser transfers bytes
// DIRECTLY to/from object storage; the API never streams file bodies. Credentials
// come from the default AWS provider chain (the ECS task role in cloud — see the
// api-task S3 policy in infrastructure/terraform/iam.tf), never from code.
// SECURITY: the bucket enforces default SSE-KMS + blocks public access; these
// presigned URLs are the only access path and expire in 15 minutes.
// =============================================================================

import { Injectable, Logger } from "@nestjs/common";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  CopyObjectCommand,
  HeadObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { assertSignableSize, type PresignResult, type StorageProvider } from "./storage.provider";
import { safeFilename } from "./safe-content-type";
import type { InlineType } from "./local-storage-signing";

@Injectable()
export class S3StorageProvider implements StorageProvider {
  private readonly logger = new Logger("Storage:S3");
  private readonly ttl = 900;
  private readonly bucket: string;
  private readonly client: S3Client;

  constructor() {
    const bucket = process.env.DOCUMENTS_BUCKET;
    if (!bucket) {
      // Fail fast: binding this provider without a bucket is a misconfiguration.
      throw new Error("DOCUMENTS_BUCKET is not set for S3StorageProvider");
    }
    this.bucket = bucket;
    this.client = new S3Client({
      region: process.env.AWS_REGION,
      // WITHOUT THIS, EVERY BROWSER UPLOAD FAILS.
      //
      // Since v3.729 the SDK computes a CRC32 for PutObject and, when
      // PRESIGNING, puts it in the query string — where it is part of the
      // signature. Presigning has no body, so the value it computes is the
      // checksum of NOTHING (AAAAAA==). S3 then validates the file the browser
      // actually sends against that and rejects it.
      //
      // Nothing local would ever show this: the stub provider does not presign
      // against S3, and the signature is perfectly valid — the upload just
      // always fails, in production, on the one path a parent walks. Found by
      // reading the URL the SDK produces rather than by running it.
      requestChecksumCalculation: "WHEN_REQUIRED",
      // Optional: set S3_ENDPOINT (+ S3_FORCE_PATH_STYLE=true) for Cloudflare R2
      // or a MinIO-compatible endpoint. Unset => real AWS S3.
      ...(process.env.S3_ENDPOINT
        ? {
            endpoint: process.env.S3_ENDPOINT,
            forcePathStyle: process.env.S3_FORCE_PATH_STYLE === "true",
          }
        : {}),
    });
  }

  async presignUpload({
    key,
    contentType,
    sizeBytes,
  }: {
    key: string;
    contentType: string;
    sizeBytes: number;
  }): Promise<PresignResult> {
    assertSignableSize(sizeBytes);
    const url = await getSignedUrl(
      this.client,
      // ContentLength makes `content-length` a SIGNED header (checked: the URL's
      // X-Amz-SignedHeaders reads `content-length;host`), so S3 refuses a PUT of
      // any other length with 403. Without it only `host` was signed and any
      // size was accepted.
      new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: contentType, ContentLength: sizeBytes }),
      { expiresIn: this.ttl },
    );
    this.logger.log(`presign PUT ${key} (${sizeBytes} bytes)`);
    return { url, expiresInSeconds: this.ttl };
  }

  /**
   * ATTACHMENT AND OCTET-STREAM BY DEFAULT, both forced by signed response
   * overrides rather than left to whatever the object happens to carry.
   *
   * A presigned PUT does not sign the Content-Type — checked against the SDK
   * itself, which puts only `host` in X-Amz-SignedHeaders — so the BROWSER
   * decides what type an uploaded object is stored as. Left alone, S3 then
   * serves it back with that type: a file uploaded as text/html comes back as a
   * page on the bucket's domain, script and all. The disposition used to be
   * attached only when a filename happened to be supplied, which made the
   * protection depend on the caller remembering.
   *
   * `inline` exists for objects the SERVER wrote with a type it validated (the
   * school logo, which must render in an <img>). It is never used for anything
   * a member of the public uploaded.
   */
  async presignDownload({
    key,
    filename,
    inline,
  }: {
    key: string;
    filename?: string;
    inline?: InlineType;
  }): Promise<PresignResult> {
    // The FOURTH hand-rolled copy of this rule, and the one that runs in cloud
    // production — it also strips no non-Latin-1 character, which AWS then signs
    // into the URL. `safeFilename` is the one definition.
    const safeName = safeFilename(filename ?? "download");
    const url = await getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ...(inline
          ? {
              ResponseContentDisposition: "inline",
              // PIN THE TYPE. Without this S3 returns the object's stored
              // ContentType, which came off a presigned PUT and is therefore the
              // uploader's claim — an inline response carrying an attacker-chosen
              // type is the stored-XSS this module already has a write-up for.
              // `inline` is the type the SERVER established, so state it.
              ResponseContentType: inline,
            }
          : {
              ResponseContentDisposition: `attachment; filename="${safeName}"`,
              ResponseContentType: "application/octet-stream",
            }),
      }),
      { expiresIn: this.ttl },
    );
    this.logger.log(`presign GET ${key}${inline ? " (inline)" : ""}`);
    return { url, expiresInSeconds: this.ttl };
  }

  async upload({ key, body, contentType }: { key: string; body: Buffer; contentType: string }): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }));
    this.logger.log(`upload ${key} (${body.length} bytes)`);
  }

  async copy({ from, to, contentType }: { from: string; to: string; contentType: string }): Promise<boolean> {
    try {
      // Server-side: up to 5 GB in one request, the bytes never leave S3. The
      // type is REPLACED with the one the server vouches for, never the PUT's.
      await this.client.send(
        new CopyObjectCommand({
          Bucket: this.bucket,
          Key: to,
          CopySource: `${this.bucket}/${from.split("/").map(encodeURIComponent).join("/")}`,
          MetadataDirective: "REPLACE",
          ContentType: contentType,
        }),
      );
      this.logger.log(`copy ${from} -> ${to}`);
      return true;
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === "NoSuchKey" || name === "NotFound") return false;
      throw err;
    }
  }

  async head(key: string, bytes: number): Promise<{ size: number; first: Buffer } | null> {
    try {
      // A RANGED GET: the object's total size comes back in Content-Range, and
      // only the first bytes cross the wire — never the whole video.
      const res = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key, Range: `bytes=0-${Math.max(0, bytes - 1)}` }),
      );
      const first = Buffer.from((await res.Body?.transformToByteArray()) ?? []);
      const total = Number(/\/(\d+)$/.exec(res.ContentRange ?? "")?.[1] ?? res.ContentLength ?? first.length);
      return { size: total, first };
    } catch {
      return null;
    }
  }

  async download(key: string, maxBytes: number): Promise<Buffer | null> {
    try {
      // RANGED to one byte past the cap: memory is bounded by the caller's
      // limit, never by what was PUT (F12/F13). A longer result means "too big".
      const res = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key, Range: `bytes=0-${Math.max(0, maxBytes)}` }),
      );
      const bytes = await res.Body?.transformToByteArray();
      return bytes ? Buffer.from(bytes) : null;
    } catch {
      return null;
    }
  }

  /**
   * HEAD the object. A presigned PUT goes straight from the browser to the
   * bucket, so this is the only way the API can know whether the bytes an upload
   * claims to have written are really there.
   *
   * A missing object answers 404/NotFound; anything else — a permissions problem,
   * a network fault — is re-raised rather than reported as "absent", because
   * "the bucket would not answer" and "the file is not there" call for different
   * responses and only one of them is the uploader's fault.
   */
  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch (err) {
      const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
      const name = (err as { name?: string })?.name;
      if (status === 404 || name === "NotFound" || name === "NoSuchKey") return false;
      this.logger.error(`HEAD ${key} failed: ${String(err)}`);
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    this.logger.log(`delete ${key}`);
  }
}
