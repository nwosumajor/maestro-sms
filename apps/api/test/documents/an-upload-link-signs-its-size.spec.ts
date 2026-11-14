// =============================================================================
// An upload link is a grant for ONE file, of ONE size
// =============================================================================
// A presigned PUT signed only `host`, so whatever the presign had checked, the
// object behind a key could be up to 5 GB: the read side was bounded later
// (`download`'s cap) but the bucket still took and billed the bytes. The size is
// now part of the signature — `content-length` on S3, the HMAC on the local
// stub — so storage itself refuses any other length.
//
// Measured against a SigV4-validating S3 server before this was written: a link
// granted for 100 bytes accepted exactly 100 and answered 403 to 99, 101 and
// 50,000; the old link took 50,000 without complaint. `S3_TEST_ENDPOINT` re-runs
// that measurement against a real server (see the gated block at the end).
// =============================================================================

import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { Readable } from "node:stream";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { S3StorageProvider } from "../../src/documents/s3-storage.provider";
import { StubStorageProvider } from "../../src/documents/storage.provider";
import { LocalStorageController } from "../../src/documents/local-storage.controller";
import { TaskService } from "../../src/task/task.service";
import { IntegrityService } from "../../src/integrity/integrity.service";

process.env.AUTH_SECRET ??= "test-secret-for-storage-signing-0123456789";

const SCHOOL = "11111111-1111-1111-1111-111111111111";
const P = (userId: string, roles: string[] = ["teacher"]) => ({ schoolId: SCHOOL, userId, roles, permissions: [] });
const run = (tx: unknown) => ({
  runAsTenant: async (_c: unknown, fn: (t: unknown) => unknown) => fn(tx),
  runAsTenantReadOnly: async (_c: unknown, fn: (t: unknown) => unknown) => fn(tx),
});

describe("S3: the size is a SIGNED header", () => {
  const build = () => {
    process.env.DOCUMENTS_BUCKET = "probe-bucket";
    process.env.AWS_REGION = "eu-west-1";
    process.env.AWS_ACCESS_KEY_ID = "AKIAEXAMPLEEXAMPLE";
    process.env.AWS_SECRET_ACCESS_KEY = "example-secret-example-secret-example";
    return new S3StorageProvider();
  };

  it("signs content-length beside host, with the exact figure granted", async () => {
    const { url } = await build().presignUpload({ key: "schools/s/submissions/1", contentType: "application/pdf", sizeBytes: 4242 });
    const q = new URL(url).searchParams;
    expect(q.get("X-Amz-SignedHeaders")).toBe("content-length;host");
    // The checksum trap this provider already documents must not have returned.
    expect(q.get("x-amz-checksum-crc32")).toBeNull();
  });

  it("refuses to mint a link with no size, or a nonsense one", async () => {
    const s3 = build();
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      await expect(s3.presignUpload({ key: "k", contentType: "application/pdf", sizeBytes: bad })).rejects.toThrow(/exact size/);
    }
  });
});

describe("the local stub enforces the same rule", () => {
  const storage = new StubStorageProvider();
  const controller = new LocalStorageController(storage);
  const keys: string[] = [];
  const grant = async (size: number) => {
    const key = `schools/${SCHOOL}/submissions/size-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    keys.push(key);
    const { url } = await storage.presignUpload({ key, contentType: "application/pdf", sizeBytes: size });
    const q = new URL(url, "http://local").searchParams;
    return { key, exp: q.get("exp")!, sig: q.get("sig")!, size: q.get("size")! };
  };
  const send = (n: number) => Readable.from([Buffer.alloc(n, 7)]) as never;

  afterAll(async () => {
    for (const k of keys) await storage.delete(k);
  });

  it("writes exactly the size it was granted", async () => {
    const g = await grant(500);
    await expect(controller.put(g.key, send(500), g.exp, g.sig, g.size)).resolves.toEqual({ ok: true });
    expect((await storage.head(g.key, 1))?.size).toBe(500);
  });

  it("stops reading at the granted size — the stream is cut there, not checked afterwards", async () => {
    const g = await grant(500);
    const spy = jest.spyOn(storage, "uploadStream");
    await controller.put(g.key, send(500), g.exp, g.sig, g.size);
    expect(spy.mock.calls[0][2]).toBe(500);
    spy.mockRestore();
  });

  it("refuses MORE than granted, and keeps nothing", async () => {
    const g = await grant(500);
    await expect(controller.put(g.key, send(501), g.exp, g.sig, g.size)).rejects.toBeInstanceOf(BadRequestException);
    expect(await storage.head(g.key, 1)).toBeNull();
  });

  it("refuses LESS than granted, and keeps nothing (S3 would 403 a short body too)", async () => {
    const g = await grant(500);
    await expect(controller.put(g.key, send(499), g.exp, g.sig, g.size)).rejects.toThrow(/does not match/);
    expect(await storage.head(g.key, 1)).toBeNull();
  });

  it("a size edited in the URL fails the signature, the same refusal as any tampering", async () => {
    const g = await grant(500);
    await expect(controller.put(g.key, send(5000), g.exp, g.sig, "5000")).rejects.toThrow(/Not available/);
  });

  it("a link with the size REMOVED is refused", async () => {
    const g = await grant(500);
    await expect(controller.put(g.key, send(500), g.exp, g.sig, undefined)).rejects.toThrow(/Not available/);
  });
});

describe("task attachments: claimed, then checked", () => {
  const svc = (tx: unknown, storage: unknown = {}) =>
    Object.assign(Object.create(TaskService.prototype), { db: run(tx), storage, log: jest.fn() }) as TaskService;

  it("a type outside PDF/JPEG/PNG is refused before any link exists", async () => {
    const presignUpload = jest.fn();
    await expect(
      svc({}, { presignUpload }).presignAttachment(P("u1") as never, "t1", { fileName: "x.html", contentType: "text/html", sizeBytes: 10 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(presignUpload).not.toHaveBeenCalled();
  });

  it("the link is minted for the claimed size", async () => {
    const presignUpload = jest.fn(async () => ({ url: "https://put", expiresInSeconds: 900 }));
    const tx = {
      taskAssignment: { findFirst: async () => ({ id: "a1" }) },
      task: { findFirst: async () => ({ status: "OPEN" }) },
    };
    await svc(tx, { presignUpload }).presignAttachment(P("u1") as never, "t1", { fileName: "w.pdf", contentType: "application/pdf", sizeBytes: 1234 });
    expect(presignUpload).toHaveBeenCalledWith(expect.objectContaining({ sizeBytes: 1234, contentType: "application/pdf" }));
  });

  it("a closed task takes no new file", async () => {
    const tx = {
      taskAssignment: { findFirst: async () => ({ id: "a1" }) },
      task: { findFirst: async () => ({ status: "COMPLETED" }) },
    };
    await expect(
      svc(tx, { presignUpload: jest.fn() }).presignAttachment(P("u1") as never, "t1", { fileName: "w.pdf", contentType: "application/pdf", sizeBytes: 10 }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it("confirm reads the bytes: nothing arrived means nothing is recorded", async () => {
    const update = jest.fn();
    const tx = { taskAssignment: { findFirst: async () => ({ id: "a1" }), update }, task: { findFirst: async () => ({ status: "OPEN" }) } };
    const storage = { download: async () => null, head: async () => null };
    await expect(
      svc(tx, storage).confirmAttachment(P("u1") as never, "t1", { key: `tasks/${SCHOOL}/t1/u1/1_w.pdf`, fileName: "w.pdf" }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(update).not.toHaveBeenCalled();
  });

  it("…and bytes that are not what they claim are refused", async () => {
    const update = jest.fn();
    const tx = { taskAssignment: { findFirst: async () => ({ id: "a1" }), update }, task: { findFirst: async () => ({ status: "OPEN" }) } };
    const storage = { download: async () => Buffer.from("<html><script>alert(1)</script>"), head: async () => ({ size: 31, first: Buffer.alloc(1) }) };
    await expect(
      svc(tx, storage).confirmAttachment(P("u1") as never, "t1", { key: `tasks/${SCHOOL}/t1/u1/1_w.pdf`, fileName: "w.pdf" }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(update).not.toHaveBeenCalled();
  });

  it("a real PDF is recorded with what it IS", async () => {
    const update = jest.fn();
    const log = jest.fn();
    const tx = { taskAssignment: { findFirst: async () => ({ id: "a1" }), update }, task: { findFirst: async () => ({ status: "OPEN" }) } };
    const pdf = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(100, 32)]);
    const s = Object.assign(svc(tx, { download: async () => pdf, upload: async () => undefined, delete: async () => undefined }), { log, taskDto: async () => ({}) }) as TaskService;
    await s.confirmAttachment(P("u1") as never, "t1", { key: `tasks/${SCHOOL}/t1/u1/1_w.pdf`, fileName: "w.pdf.exe" });
    expect(update).toHaveBeenCalled();
    expect((log.mock.calls[0] as unknown[])[4]).toMatchObject({ contentType: "application/pdf", sizeBytes: pdf.length });
    // Filed under the sniffed type's extension, whatever the browser called it.
    expect(update.mock.calls[0][0].data).toMatchObject({ attachmentName: "w.pdf" });
  });

  it("a key outside the caller's own folder is refused before storage is asked", async () => {
    const download = jest.fn();
    await expect(
      svc({}, { download }).confirmAttachment(P("u1") as never, "t1", { key: `tasks/${SCHOOL}/t1/someone-else/1_w.pdf`, fileName: "w.pdf" }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(download).not.toHaveBeenCalled();
  });
});

describe("a pupil's file answer: confirm asks the bucket, not the pupil", () => {
  const svc = (head: unknown) => {
    const update = jest.fn();
    // An ordinary (untimed) assessment: confirm now asks whether the paper may
    // still be written to, as the presign beside it always did.
    const tx = { submission: { update }, assessment: { findFirst: async () => ({ timed: false, durationMinutes: null, opensAt: null, closesAt: null }) } };
    const s = Object.assign(Object.create(IntegrityService.prototype), {
      db: run(tx),
      // A bucket holding an object of `head.size` bytes: a ranged read returns at
      // most the cap plus one, as the real provider does; the seal (F73) writes
      // the checked bytes to a new key and drops the pupil's.
      storage: {
        head: async () => head,
        download: async (_k: string, max: number) => {
          const h = head as { size: number } | null;
          return h ? Buffer.alloc(Math.min(h.size, max + 1), 1) : null;
        },
        upload: async () => undefined,
        delete: async () => undefined,
      },
      audit: { record: jest.fn() },
      loadOwnSubmission: async () => ({ id: "sub", fileKey: "submissions/s/sub/1_a.pdf" }),
    }) as IntegrityService;
    return { s, update };
  };
  const ctx = { schoolId: SCHOOL, userId: "pupil" };

  it("nothing arrived: refused, and not marked uploaded", async () => {
    const { s, update } = svc(null);
    await expect(s.confirmSubmissionFile(ctx as never, "sub")).rejects.toBeInstanceOf(BadRequestException);
    expect(update).not.toHaveBeenCalled();
  });

  it("over the ceiling: refused", async () => {
    const { s, update } = svc({ size: 30 * 1024 * 1024, first: Buffer.alloc(1) });
    await expect(s.confirmSubmissionFile(ctx as never, "sub")).rejects.toThrow(/The limit is 25 MB/);
    expect(update).not.toHaveBeenCalled();
  });

  it("there and within the ceiling: marked uploaded", async () => {
    const { s, update } = svc({ size: 2_000, first: Buffer.alloc(1) });
    await s.confirmSubmissionFile(ctx as never, "sub");
    // ...pointing at the copy that was looked at, which no upload link can overwrite.
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { fileUploaded: true, fileKey: "submissions/s/sub/1_a.pdf.sealed" } }));
  });
});

describe("every browser uploader states the size it is sending", () => {
  // The server REQUIRES it now; an uploader that forgot would fail on every
  // file. Computed from the web tree: every component that asks for an upload
  // link (a presign or upload-url request) must send `sizeBytes`.
  const WEB = join(__dirname, "../../../web");
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      if (f === "node_modules" || f.startsWith(".")) return [];
      return statSync(p).isDirectory() ? walk(p) : /\.(tsx?|mjs)$/.test(f) && !/__tests__|\.test\./.test(p) ? [p] : [];
    });
  const files = [...walk(join(WEB, "components")), ...walk(join(WEB, "lib"))];

  it("finds the uploaders, and each sends sizeBytes", () => {
    const uploaders = files.filter((f) => {
      const s = readFileSync(f, "utf8");
      return /method: "PUT",\s*body: file\b/.test(s);
    });
    expect(uploaders.length).toBeGreaterThanOrEqual(5);
    const missing = uploaders.filter((f) => !/sizeBytes: file\.size/.test(readFileSync(f, "utf8")));
    expect(missing.map((f) => f.replace(WEB, "apps/web"))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The measurement itself, against a REAL S3-compatible server. Set
// S3_TEST_ENDPOINT (+ S3_TEST_ACCESS_KEY / S3_TEST_SECRET_KEY / S3_TEST_BUCKET)
// to run it; e.g. `docker run -p 9100:7070 -e ROOT_ACCESS_KEY=… -e
// ROOT_SECRET_KEY=… versity/versitygw:v1.0.10 --port :7070 posix /tmp`.
// ---------------------------------------------------------------------------
const live = process.env.S3_TEST_ENDPOINT ? describe : describe.skip;
live("against a real S3-compatible server", () => {
  it("accepts exactly the granted length and refuses every other", async () => {
    process.env.DOCUMENTS_BUCKET = process.env.S3_TEST_BUCKET ?? "probe";
    process.env.AWS_REGION = "us-east-1";
    process.env.S3_ENDPOINT = process.env.S3_TEST_ENDPOINT;
    process.env.S3_FORCE_PATH_STYLE = "true";
    process.env.AWS_ACCESS_KEY_ID = process.env.S3_TEST_ACCESS_KEY;
    process.env.AWS_SECRET_ACCESS_KEY = process.env.S3_TEST_SECRET_KEY;
    const s3 = new S3StorageProvider();
    const key = `schools/${SCHOOL}/submissions/live-${Date.now()}`;
    const { url } = await s3.presignUpload({ key, contentType: "application/pdf", sizeBytes: 100 });
    const put = async (n: number) => (await fetch(url, { method: "PUT", body: Buffer.alloc(n, 1), headers: { "content-type": "application/pdf" } })).status;
    expect(await put(101)).toBe(403);
    expect(await put(50_000)).toBe(403);
    expect(await put(99)).toBe(403);
    expect(await put(100)).toBe(200);
    expect((await s3.head(key, 1))?.size).toBe(100);
    await s3.delete(key);
  });
});

afterAll(async () => {
  await fs.rm(path.join(os.tmpdir(), "sms-storage", "schools", SCHOOL), { recursive: true, force: true }).catch(() => undefined);
  void NotFoundException;
});
