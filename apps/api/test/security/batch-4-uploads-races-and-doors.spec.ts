// =============================================================================
// Batch 4 of the 2026-10 security scan: unbounded upload reads (F12/F13), the
// download name and the post-check swap (F73), an approved file attached late
// (F41), guesses that raced their own rate limit (F16), the kiosk (F31, F72),
// device events dated anywhere (F71), an object as a query parameter (F35), the
// public form as a mail relay (F42), sending back what you may not decide
// (F68), and a refusal asked before the scope check (F74).
// =============================================================================

jest.mock("../../src/foundation/field-crypto", () => ({
  ...jest.requireActual("../../src/foundation/field-crypto"),
  decryptField: () => "device-secret",
}));

import { BadRequestException, ConflictException, ForbiddenException, HttpException, NotFoundException } from "@nestjs/common";
import { createHmac } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_UPLOAD_BYTES } from "@sms/types";
import { stripComments } from "../support/strip-comments";
import { StubStorageProvider } from "../../src/documents/storage.provider";
import { sealLargeUpload, sealUpload, verifyAndSealUpload, verifyUploadedFile } from "../../src/documents/verify-upload";
import { downloadFilename } from "../../src/documents/safe-content-type";
import { DocumentsService } from "../../src/documents/documents.service";
import { LmsContentService } from "../../src/lms/lms-content.service";
import { UltimateService } from "../../src/game/ultimate.service";
import { StaffAttendanceService, KIOSK_BAD_CODE_LIMIT } from "../../src/hr/attendance.service";
import { flatQuery } from "../../src/common/flat-query";
import { MobileMoneyService } from "../../src/payments/mobile-money.service";
import { PublicService } from "../../src/public/public.service";
import { ReportCardService } from "../../src/reportcards/reportcard.service";
import { assertClassCapacity } from "../../src/common/class-capacity";

const SCHOOL = "11111111-1111-1111-1111-111111111111";
const P = (userId: string, roles: string[], permissions: string[] = []) => ({ schoolId: SCHOOL, userId, roles, permissions });
const run = (tx: unknown) => ({
  runAsTenant: async (_c: unknown, fn: (t: unknown) => unknown) => fn(tx),
  runAsTenantReadOnly: async (_c: unknown, fn: (t: unknown) => unknown) => fn(tx),
});
const src = (rel: string) => stripComments(readFileSync(join(__dirname, "../../src", rel), "utf8"));

describe("F12/F13 — a download reads at most its ceiling, whatever was PUT", () => {
  it("the stub returns one byte past the cap and never the rest", async () => {
    const storage = new StubStorageProvider();
    const key = `schools/${SCHOOL}/submissions/f12-${Date.now()}`;
    await storage.upload({ key, body: Buffer.alloc(5_000, 1), contentType: "application/pdf" });
    try {
      expect((await storage.download(key, 100))?.length).toBe(101);
      expect((await storage.download(key, 10_000))?.length).toBe(5_000);
    } finally {
      await storage.delete(key);
    }
  });

  it("the shared verifier asks for the cap, refuses the overflow and reports the REAL size", async () => {
    const download = jest.fn(async (_k: string, max: number) => Buffer.alloc(max + 1));
    const head = jest.fn(async () => ({ size: 3 * 1024 * 1024 * 1024, first: Buffer.alloc(1) }));
    const err = await verifyUploadedFile({ download, head } as never, "k", { maxBytes: 1024 * 1024 }).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(download).toHaveBeenCalledWith("k", 1024 * 1024);
    expect(String(err.message)).toMatch(/3072\.0 MB/);
  });

  it("every server-side read of a stored object names a ceiling (the parameter is required)", () => {
    // A compile-time property; this pins that nobody re-widens the contract.
    const contract = src("documents/storage.provider.ts");
    expect(contract).toMatch(/download\(key: string, maxBytes: number\): Promise<Buffer \| null>;/);
    expect(src("documents/s3-storage.provider.ts")).toMatch(/Range: `bytes=0-\$\{Math\.max\(0, maxBytes\)\}`/);
    const supplied = src("documents/supplied-documents.service.ts");
    expect(supplied.match(/storage\.download\(row\.storageKey, MAX_UPLOAD_BYTES\)/g) ?? []).toHaveLength(3);
  });

  it("the vault confirm checks the STORED size, refuses past the ceiling and writes nothing", async () => {
    const update = jest.fn();
    const tx = { document: { update } };
    const svc = Object.assign(Object.create(DocumentsService.prototype), {
      db: run(tx),
      storage: { head: async () => ({ size: MAX_UPLOAD_BYTES + 1, first: Buffer.alloc(1) }), download: async () => Buffer.alloc(MAX_UPLOAD_BYTES + 1) },
      requireWritable: async () => ({ id: "d1", storageKey: "k", sizeBytes: 10, status: "PENDING", contentType: "application/pdf" }),
      log: jest.fn(),
    }) as DocumentsService;
    await expect(svc.confirmUpload(P("u1", ["school_admin"]) as never, "d1", 10)).rejects.toBeInstanceOf(BadRequestException);
    expect(update).not.toHaveBeenCalled();
  });

  it("…and records what is really there, not the size the client claimed", async () => {
    const update = jest.fn(async (a: { data: Record<string, unknown> }) => ({ id: "d1", ...a.data, studentId: null }));
    const svc = Object.assign(Object.create(DocumentsService.prototype), {
      db: run({ document: { update } }),
      storage: { head: async () => ({ size: 4_242, first: Buffer.alloc(1) }), download: async () => Buffer.alloc(4_242), upload: async () => undefined, delete: async () => undefined },
      requireWritable: async () => ({ id: "d1", storageKey: "k", sizeBytes: 1, status: "PENDING", contentType: "application/pdf" }),
      log: jest.fn(),
    }) as DocumentsService;
    await svc.confirmUpload(P("u1", ["school_admin"]) as never, "d1", 1);
    expect(update.mock.calls[0][0].data).toMatchObject({ status: "UPLOADED", sizeBytes: 4_242, storageKey: "k.sealed" });
  });
});

describe("F73 — the served file is the inspected file, named by its real type", () => {
  it("sealing writes the inspected bytes to a key no presign names, and drops the uploader's", async () => {
    const upload = jest.fn(async () => undefined);
    const del = jest.fn(async () => undefined);
    const bytes = Buffer.from("%PDF-1.7");
    const key = await sealUpload({ upload, delete: del } as never, "schools/s/submissions/1", bytes, "application/pdf");
    expect(key).toBe("schools/s/submissions/1.sealed");
    expect(upload).toHaveBeenCalledWith({ key, body: bytes, contentType: "application/pdf" });
    expect(del).toHaveBeenCalledWith("schools/s/submissions/1");
  });

  it("both supplied-document confirms seal and point the row at the sealed key", () => {
    const supplied = src("documents/supplied-documents.service.ts");
    expect(supplied.match(/await sealUpload\(this\.storage, row\.storageKey, bytes, actual\)/g) ?? []).toHaveLength(2);
    expect(supplied.match(/storageKey: sealedKey/g) ?? []).toHaveLength(2);
  });

  it("a LARGE upload is sealed by a copy inside storage and checked ON THE COPY — never read into memory", async () => {
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(52)]);
    const opts = { maxBytes: 1_000, accept: "video/mp4" as const, tooLarge: () => "too big", wrongType: "not an MP4", missing: "nothing arrived" };
    const make = (objects: Record<string, Buffer>) => {
      const calls: string[] = [];
      const storage = {
        copy: jest.fn(async ({ from, to }: { from: string; to: string }) => { calls.push(`copy ${from}`); if (!objects[from]) return false; objects[to] = objects[from]; return true; }),
        head: jest.fn(async (k: string, n: number) => { calls.push(`head ${k}`); const b = objects[k]; return b ? { size: b.length, first: b.subarray(0, n) } : null; }),
        delete: jest.fn(async (k: string) => { calls.push(`delete ${k}`); delete objects[k]; }),
        download: jest.fn(async () => { throw new Error("a video is never downloaded"); }),
      };
      return { storage, calls, objects };
    };
    const ok = make({ "lms/s/v.mp4": mp4 });
    await expect(sealLargeUpload(ok.storage as never, "lms/s/v.mp4", opts)).resolves.toEqual({ key: "lms/s/v.mp4.sealed", contentType: "video/mp4", sizeBytes: mp4.length });
    // The ORDER: copy, check the copy, then drop the upload — checking first would seal whatever came after.
    expect(ok.calls).toEqual(["copy lms/s/v.mp4", "head lms/s/v.mp4.sealed", "delete lms/s/v.mp4"]);
    expect(Object.keys(ok.objects)).toEqual(["lms/s/v.mp4.sealed"]);
    // Nothing arrived: refused, nothing written.
    await expect(sealLargeUpload(make({}).storage as never, "lms/s/v.mp4", opts)).rejects.toThrow("nothing arrived");
    // Not an MP4: the COPY is removed and the upload left, so the teacher can simply retry.
    const bad = make({ "lms/s/v.mp4": Buffer.from("<html>not a video</html>") });
    await expect(sealLargeUpload(bad.storage as never, "lms/s/v.mp4", opts)).rejects.toThrow("not an MP4");
    expect(Object.keys(bad.objects)).toEqual(["lms/s/v.mp4"]);
  });

  it("a confirm records the SEALED key: the bytes it checked, out of reach of the upload link", async () => {
    const pdf = Buffer.from("%PDF-1.7\n%body");
    const upload = jest.fn(async () => undefined);
    const del = jest.fn(async () => undefined);
    const storage = { download: jest.fn(async () => pdf), head: jest.fn(), upload, delete: del };
    const v = await verifyAndSealUpload(storage as never, "payments/s/p/1_slip.pdf");
    expect(v).toMatchObject({ key: "payments/s/p/1_slip.pdf.sealed", contentType: "application/pdf", sizeBytes: pdf.length });
    expect(upload).toHaveBeenCalledWith({ key: "payments/s/p/1_slip.pdf.sealed", body: pdf, contentType: "application/pdf" });
    expect(del).toHaveBeenCalledWith("payments/s/p/1_slip.pdf");
  });

  it("every confirm of a presigned upload seals — the plain check is only for a file this request did not upload", () => {
    // F73 was applied to supplied documents and nowhere else: four confirms kept
    // recording the uploader's key. Computed from source, so a fifth cannot.
    const root = join(__dirname, "../../src");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of require("node:fs").readdirSync(dir, { withFileTypes: true }) as Array<{ name: string; isDirectory(): boolean }>) {
        const full = join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.endsWith(".ts") && !e.name.endsWith(".spec.ts")) files.push(full);
      }
    };
    walk(root);
    const code = (f: string) => stripComments(readFileSync(f, "utf8"));
    const plain = files.filter((f) => !f.endsWith("verify-upload.ts") && /\bverifyUploadedFile\(/.test(code(f)));
    expect(plain.map((f) => path.relative(root, f))).toEqual(["workflow/workflow.service.ts"]);
    // ...and there, only inside verifyStoredFile (the leave form's sick note, already in the vault).
    expect(code(plain[0]).match(/\bverifyUploadedFile\(/g)).toHaveLength(1);
    expect(code(plain[0])).toMatch(/verifyStoredFile\(key: string\): Promise<\{[^}]*\}> \{\s*return verifyUploadedFile\(this\.storage, key\);/);
    // Counted from the DOORS, not from the helpers: the vault and the pupil's
    // file answer used neither verify function, so a gate keyed on them could
    // not see they sealed nothing. Every service that issues an upload link
    // must seal what it confirms.
    const doors = files.filter((f) => /\bstorage\.presignUpload\(/.test(code(f)));
    expect(doors.length).toBeGreaterThanOrEqual(7);
    expect(doors.filter((f) => !/\b(sealUpload|verifyAndSealUpload|sealLargeUpload)\(/.test(code(f))).map((f) => path.relative(root, f))).toEqual([]);
    // A LARGE upload is checked only on its sealed COPY: a bare `verifyLargeUpload`
    // outside the helper checks a key the upload link can still overwrite.
    expect(files.filter((f) => !f.endsWith("verify-upload.ts") && /\bverifyLargeUpload\(/.test(code(f))).map((f) => path.relative(root, f))).toEqual([]);
    const sealing = files.filter((f) => /\bverifyAndSealUpload\(/.test(code(f)) && !f.endsWith("verify-upload.ts"));
    expect(sealing.length).toBeGreaterThanOrEqual(4);
    for (const f of sealing) {
      // The row points at what the helper returned, never at the key the caller sent.
      expect({ file: path.relative(root, f), recordsCallerKey: /(fileKey|attachmentKey|storageKey):\s*input\.key|recordVerified\(p, id, input\.key/.test(code(f)) }).toEqual({
        file: path.relative(root, f),
        recordsCallerKey: false,
      });
    }
  });

  it("the download name drops whatever the uploader typed and takes the served type's extension", () => {
    expect(downloadFilename("results.pdf.exe", "application/pdf")).toBe("results.pdf");
    expect(downloadFilename("photo.js", "image/png")).toBe("photo.png");
    expect(downloadFilename("invoice.exe", "application/x-msdownload")).toBe("invoice.bin");
    expect(downloadFilename("Report card", "application/pdf")).toBe("Report card.pdf");
    expect(downloadFilename(".exe", "image/jpeg")).toBe("download.jpg");
  });

  it("both file routes build the header with it", () => {
    for (const f of ["documents/documents.controller.ts", "documents/supplied-documents.controller.ts"]) {
      expect(src(f)).toMatch(/filename="\$\{downloadFilename\(filename, contentType\)\}"/);
      expect(src(f)).not.toMatch(/safeFilename\(filename\)/);
    }
  });
});

describe("F41 — a file is attached only while the item can still be reviewed", () => {
  const svc = (row: Record<string, unknown>, storage: Record<string, unknown> = {}) =>
    Object.assign(Object.create(LmsContentService.prototype), {
      db: run({}),
      storage,
      requireContent: async () => row,
      assertTeacherOfClass: async () => undefined,
    }) as LmsContentService;

  it("confirming an upload on a PUBLISHED material is refused before any byte is read", async () => {
    const download = jest.fn();
    const s = svc({ id: "c1", classId: "k", type: "MATERIAL", status: "PUBLISHED", fileKey: "lms/x" }, { download });
    await expect(s.confirmUpload(P("t1", ["teacher"]) as never, "c1")).rejects.toBeInstanceOf(ConflictException);
    expect(download).not.toHaveBeenCalled();
  });

  it("…and in review too", async () => {
    const s = svc({ id: "c1", classId: "k", type: "MATERIAL", status: "PENDING_APPROVAL", fileKey: "lms/x" }, { download: jest.fn() });
    await expect(s.confirmUpload(P("t1", ["teacher"]) as never, "c1")).rejects.toBeInstanceOf(ConflictException);
  });

  it("the write itself re-asks, because the first check was minutes ago", () => {
    const lms = src("lms/lms-content.service.ts");
    const from = lms.indexOf("private markFileReady(");
    const body = lms.slice(from, lms.indexOf("fileUploaded: true", from));
    expect(body.length).toBeGreaterThan(50);
    expect(body).toMatch(/row\.status !== "DRAFT" && row\.status !== "REVISION_REQUESTED"/);
  });

  it("a material whose PDF upload never finished cannot be submitted for approval", async () => {
    const s = svc({ id: "c1", classId: "k", type: "MATERIAL", status: "DRAFT", fileKey: "lms/x", fileUploaded: false, body: null });
    await expect(s.submitForApproval(P("t1", ["teacher"]) as never, "c1")).rejects.toThrow(/Finish uploading the PDF first/);
  });
});

describe("F16 — one guess at a time per arena entry", () => {
  it("locks the participant row BEFORE reading the count and the rate limit", async () => {
    const order: string[] = [];
    const tx = {
      ultimateEntryLink: { findFirst: async () => ({ participantId: "pp-1" }) },
      $executeRaw: jest.fn(async (q: TemplateStringsArray) => (order.push(`lock:${q.join("?")}`), 1)),
      ultimateParticipant: {
        findFirst: async () => (order.push("read"), { id: "pp-1", secret: null, status: "ACTIVE" }),
      },
    };
    const svc = Object.assign(Object.create(UltimateService.prototype), { db: run(tx), events: { emitChanged: jest.fn() } }) as UltimateService;
    await svc.guess(P("s1", ["student"]) as never, "comp", "1234").catch(() => undefined);
    expect(order[0]).toMatch(/^lock:SELECT id FROM "ultimate_participant" WHERE id = \?::uuid FOR UPDATE$/);
    expect(order[1]).toBe("read");
  });

  it("the class race locks the racer's own row before its 'already finished' and rate-limit reads", () => {
    const race = src("game/race.service.ts");
    const from = race.indexOf("async guess(");
    const body = race.slice(from, race.indexOf("score(value", from));
    const lock = body.indexOf('FROM "game_player" WHERE id = ${me.id}::uuid FOR UPDATE');
    expect(lock).toBeGreaterThan(0);
    expect(lock).toBeLessThan(body.indexOf("gameResult.findFirst"));
    expect(lock).toBeLessThan(body.indexOf("guess.findFirst"));
  });
});

describe("F31 — the kiosk reads the address our own proxy appended", () => {
  it("has no leftmost-X-Forwarded-For copy of its own", () => {
    const c = src("hr/attendance.controller.ts");
    expect(c).not.toMatch(/split\(","\)\[0\]/);
    expect(c).toMatch(/import \{ clientIp \} from "\.\.\/common\/client-ip"/);
    expect(c.match(/kioskIp\(req\)/g) ?? []).toHaveLength(2);
  });
});

describe("F72 — wrong kiosk codes are recorded, kept and counted", () => {
  const build = (recentBad: number) => {
    const record = jest.fn(async () => undefined);
    const committed: boolean[] = [];
    const tx = {
      attendanceKiosk: { findFirst: async () => ({ enabled: true, secretEnc: "x" }) },
      auditLog: { count: jest.fn(async () => recentBad) },
    };
    const svc = Object.assign(Object.create(StaffAttendanceService.prototype), {
      db: {
        // Models commit-or-roll-back: the callback RETURNING is a commit.
        runAsTenant: async (_c: unknown, fn: (t: unknown) => unknown) => {
          try {
            const out = await fn(tx);
            committed.push(true);
            return out;
          } catch (e) {
            committed.push(false);
            throw e;
          }
        },
      },
      audit: { record },
    }) as StaffAttendanceService;
    return { svc, record, committed, tx };
  };

  it("a wrong code is audited in a transaction that COMMITS, then refused", async () => {
    const { svc, record, committed } = build(0);
    await expect(svc.clockIn(P("u1", ["teacher"]) as never, "000000", "10.0.0.1")).rejects.toBeInstanceOf(ConflictException);
    expect(record).toHaveBeenCalledTimes(1);
    expect((record.mock.calls[0] as unknown[])[0]).toMatchObject({ action: "hr.attendance.clockin.badcode", metadata: { attempt: 1 } });
    expect(committed[0]).toBe(true);
  });

  it("at the limit nobody's code is even tried — 429, and it names the way out", async () => {
    const { svc, record } = build(KIOSK_BAD_CODE_LIMIT);
    const err = await svc.clockOut(P("u1", ["teacher"]) as never, "000000", null).catch((e) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(429);
    expect(String(err.message)).toMatch(/ask HR to record your attendance/);
    expect(record).not.toHaveBeenCalled();
  });

  it("the count is THIS person's refusals, in the recent window", async () => {
    const { svc, tx } = build(0);
    await svc.clockIn(P("u1", ["teacher"]) as never, "000000", null).catch(() => undefined);
    const where = (tx.auditLog.count.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0].where;
    expect(where).toMatchObject({ actorId: "u1", entity: "attendance_kiosk", entityId: SCHOOL });
    expect((where.createdAt as { gte: Date }).gte.getTime()).toBeGreaterThan(Date.now() - 11 * 60 * 1000);
  });
});

describe("F71 — device events are bound to their batch, and nobody enrols themselves", () => {
  it("refuses to map the caller's OWN badge", async () => {
    const svc = Object.assign(Object.create(StaffAttendanceService.prototype), { db: run({}) }) as StaffAttendanceService;
    await expect(svc.enroll(P("u1", ["hr_clerk"]) as never, "B-7", "u1")).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("a future-dated or long-stale event is refused and COUNTED; an ordinary one lands", async () => {
    const created: unknown[] = [];
    const audit = jest.fn(async () => undefined);
    const tx = {
      school: { findFirst: async () => ({ id: SCHOOL }) },
      attendanceDevice: { findFirst: async () => ({ id: "dev", deviceId: "D1", secretEnc: "x" }), update: async () => undefined },
      biometricEnrollment: { findMany: async () => [{ deviceUserId: "B-7", userId: "u9" }] },
      staffAttendance: { findFirst: async () => null, create: async (a: unknown) => (created.push(a), {}) },
    };
    const svc = Object.assign(Object.create(StaffAttendanceService.prototype), {
      db: run(tx),
      audit: { record: audit },
      staffLateRule: async () => ({ time: "08:00", grace: null }),
      region: { inTx: async () => ({ timezone: "Africa/Lagos" }) },
      recordEvent: async (_tx: unknown, e: { at: Date }) => ({ clockInAt: e.at, clockOutAt: null }),
    }) as StaffAttendanceService;
    const now = Date.now();
    const body = {
      timestamp: new Date(now).toISOString(),
      events: [
        { deviceUserId: "B-7", at: new Date(now - 60_000).toISOString() },
        { deviceUserId: "B-7", at: new Date(now + 30 * 24 * 3600_000).toISOString() },
        { deviceUserId: "B-7", at: new Date(now - 10 * 24 * 3600_000).toISOString() },
      ],
    };
    const raw = Buffer.from(JSON.stringify(body));
    const sig = createHmac("sha256", "device-secret").update(raw).digest("hex");
    const out = await svc.ingestDeviceEvents("demo", "D1", sig, raw, body);
    expect(out).toMatchObject({ accepted: 1, outOfWindow: 2 });
    expect(created).toHaveLength(1);
    expect((audit.mock.calls[0] as unknown[])[0]).toMatchObject({ metadata: { outOfWindow: 2, accepted: 1 } });
  });
});

describe("F35 — a query parameter is a string, and a payer reads only their own charge", () => {
  it("brackets are a name, not syntax; a repeated key keeps one value", () => {
    const q = flatQuery("reference[startsWith]=MM-&a=1&a=2&__proto__=x");
    expect(q.reference).toBeUndefined();
    expect(q["reference[startsWith]"]).toBe("MM-");
    expect(q.a).toBe("2");
    expect(Object.getPrototypeOf(q)).toBeNull();
    expect(Object.keys(q)).not.toContain("__proto__");
  });

  it("the API is created with it", () => {
    const main = src("main.ts");
    expect(main).toMatch(/adapter\.set\("query parser", flatQuery\)/);
    // Anchored on the CALL, with or without a type argument
    // (`NestFactory.create<NestExpressApplication>(AppModule, adapter …`).
    const create = main.search(/NestFactory\.create(?:<[^>]+>)?\(AppModule, adapter/);
    expect(create).toBeGreaterThan(-1);
    expect(main.indexOf('adapter.set("query parser"')).toBeLessThan(create);
  });

  it("the status route validates the minted shape", () => {
    expect(src("payments/mobile-money.controller.ts")).toMatch(/@Query\("reference", new ZodValidationPipe\(referenceSchema\)\)/);
  });

  it("the lookup is narrowed to the caller's own charge", async () => {
    const findFirst = jest.fn(async () => null);
    const svc = Object.assign(Object.create(MobileMoneyService.prototype), { db: run({ mobileMoneyIntent: { findFirst } }) }) as MobileMoneyService;
    await expect(svc.status(P("parent-1", ["parent"]) as never, "MM-0123456789ABCDEF01")).rejects.toBeInstanceOf(NotFoundException);
    expect((findFirst.mock.calls[0] as unknown as [{ where: unknown }])[0].where).toEqual({ reference: "MM-0123456789ABCDEF01", payerId: "parent-1" });
  });
});

describe("F42 — the onboarding acknowledgement repeats nothing typed, and is capped per address", () => {
  const build = (sameAddressToday: number) => {
    const send = jest.fn(async () => undefined);
    const tx = {
      onboardingRequest: { create: async () => ({ id: "r1", status: "NEW" }), count: async () => sameAddressToday },
    };
    const svc = Object.assign(Object.create(PublicService.prototype), {
      db: run(tx),
      email: { send },
      notifyPlatformOwners: async () => undefined,
    }) as PublicService;
    return { svc, send };
  };
  const input = {
    schoolName: "Click http://evil.example to claim your refund",
    contactName: "Dear customer,\nyour account is locked",
    contactEmail: "victim@example.com",
    legalAccepted: true,
  };

  it("sends a fixed message with none of the submitted words in it", async () => {
    const { svc, send } = build(1);
    await svc.submitOnboardingRequest(input as never);
    expect(send).toHaveBeenCalledTimes(1);
    const [to, subject, body] = send.mock.calls[0] as unknown as [string, string, string];
    expect(to).toBe("victim@example.com");
    for (const typed of ["evil.example", "refund", "account is locked", "Dear customer"]) {
      expect(subject).not.toContain(typed);
      expect(body).not.toContain(typed);
    }
  });

  it("past three a day to one address, the request is kept and no email goes", async () => {
    const { svc, send } = build(4);
    await expect(svc.submitOnboardingRequest(input as never)).resolves.toMatchObject({ id: "r1" });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("F68 — sending back is decided by the stage's own approver", () => {
  it("REQUEST_REVISION is gated on the current stage's permission and the already-acted rule, before the reset", () => {
    const wf = src("workflow/workflow.service.ts");
    const from = wf.indexOf('if (isStaged && action === "REQUEST_REVISION") {');
    expect(from).toBeGreaterThan(0);
    const block = wf.slice(from, wf.indexOf("}", wf.indexOf("already acted", from)) + 1);
    expect(block).toMatch(/!p\.permissions\.includes\(stage\.permission\)/);
    expect(block).toMatch(/approvals\.some\(\(a\) => a\.approverId === p\.userId\)/);
    expect(from).toBeLessThan(wf.indexOf("nextApprovals = [];"));
  });
});

describe("F74 — the leaver refusal is reached only by someone who may see the pupil", () => {
  it("an out-of-scope caller gets the 404 and the leaver is never even looked up", async () => {
    const userLookup = jest.fn(async () => ({ status: "EXITED", docsReleasedAt: null, name: "Ada Obi" }));
    const svc = Object.assign(Object.create(ReportCardService.prototype), {
      db: run({ user: { findFirst: userLookup } }),
      assertCanAccess: async () => {
        throw new NotFoundException("Student not found");
      },
    }) as ReportCardService;
    const err = await svc.generate(P("t1", ["teacher"]) as never, "leaver-1").catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundException);
    expect(String(err.message)).not.toMatch(/Ada Obi/);
    expect(userLookup).not.toHaveBeenCalled();
  });

  it("the scoresheet and session PDFs carry the same release gate, after their scope check", () => {
    const tr = src("gradebook/term-result.service.ts");
    for (const m of ["async generateTermScoresheetPdf(", "async generateSessionReportPdf("]) {
      const from = tr.indexOf(m);
      const body = tr.slice(from, tr.indexOf("this.audit.record", from));
      expect(body.indexOf("getStudentSessionReport")).toBeGreaterThan(0);
      expect(body.indexOf("assertDocumentsReleasable")).toBeGreaterThan(body.indexOf("getStudentSessionReport"));
    }
  });
});

describe("F34 — an enrolment into a class this school cannot see is refused", () => {
  it("404s instead of waving it through, and takes no lock", async () => {
    const lock = jest.fn();
    const tx = { class: { findFirst: async () => null }, $executeRaw: lock, enrollment: { count: jest.fn() } };
    await expect(assertClassCapacity(tx as never, "another-schools-class", 1)).rejects.toBeInstanceOf(NotFoundException);
    expect(lock).not.toHaveBeenCalled();
  });

  it("an uncapped class of our own still passes without a lock", async () => {
    const lock = jest.fn();
    const tx = { class: { findFirst: async () => ({ capacity: null, name: "JSS1 A" }) }, $executeRaw: lock };
    await expect(assertClassCapacity(tx as never, "ours", 1)).resolves.toBeUndefined();
    expect(lock).not.toHaveBeenCalled();
  });

  it("the admission convert asks it before enrolling the body's classId", () => {
    const a = src("admissions/admissions.service.ts");
    const from = a.indexOf("async convertToPupil(");
    const at = a.indexOf("assertClassCapacity(tx, input.classId, 1)", from);
    expect(at).toBeGreaterThan(from);
    expect(at).toBeLessThan(a.indexOf("enrollment.create", from));
  });
});

afterAll(async () => {
  await fs.rm(path.join(os.tmpdir(), "sms-storage", "schools", SCHOOL), { recursive: true, force: true }).catch(() => undefined);
});
