/**
 * A lesson VIDEO a teacher uploads (MP4), approved like any lesson.
 *
 * Pinned, driven through the real LmsContentService:
 *   - the body stores NO url for an uploaded video;
 *   - presign takes an MP4 up to the recording ceiling on an UPLOAD video only,
 *     and writes the upload down for the abandoned-upload sweep;
 *   - confirm checks size and first bytes through `storage.head` and NEVER reads
 *     the whole video into memory (`download` is not called);
 *   - an uploaded-video item cannot be submitted for approval with no file;
 *   - playback is a signed inline video/mp4 link, only for a ready file, audited.
 */
import { MAX_RECORDING_BYTES } from "@sms/types";
import { LmsContentService } from "../../src/lms/lms-content.service";

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from("ftypisom"), Buffer.alloc(200, 1)]);
const NOT_MP4 = Buffer.from("<html><script>alert(1)</script></html>");
const teacher = { schoolId: "S", userId: "t-1", roles: ["teacher"], permissions: ["lms.content.write", "lms.content.read"] };

function makeService(opts: { provider?: string; status?: string; fileUploaded?: boolean; head?: { size: number; first: Buffer } | null } = {}) {
  const row = {
    id: "c-1",
    schoolId: "S",
    classId: "cls-1",
    type: "VIDEO",
    status: opts.status ?? "DRAFT",
    title: "Photosynthesis explained",
    body: { kind: "VIDEO", provider: opts.provider ?? "UPLOAD" },
    authorId: "t-1",
    fileKey: "lms/S/c-1/123_lesson.mp4",
    fileName: "lesson.mp4",
    fileUploaded: opts.fileUploaded ?? false,
    subjectId: null,
    termId: null,
    approvalRequestId: null,
  };
  const update = jest.fn(async ({ data }: { data: Record<string, unknown> }) => Object.assign(row, data));
  const pending = { create: jest.fn(async () => ({})), deleteMany: jest.fn(async () => ({ count: 1 })) };
  const audit = jest.fn();
  const tx = {
    lmsContent: { findFirst: jest.fn(async () => row), update },
    pendingUpload: pending,
    classSubjectTeacher: { findFirst: jest.fn(async () => ({ id: "cst" })), findMany: jest.fn(async () => [{ classId: "cls-1" }]) },
    class: {
      findFirst: jest.fn(async () => ({ id: "cls-1", supervisorId: "t-1" })),
      findMany: jest.fn(async () => [{ id: "cls-1", supervisorId: "t-1" }]),
    },
    enrollment: { findFirst: jest.fn(async () => ({ id: "e-1" })), findMany: jest.fn(async () => []) },
    user: { findFirst: jest.fn(async () => ({ name: "A Teacher" })), findMany: jest.fn(async () => [{ id: "t-1", name: "A Teacher" }]) },
  } as never;
  const storage = {
    presignUpload: jest.fn(async () => ({ url: "https://put", expiresInSeconds: 60 })),
    presignDownload: jest.fn(async (a: { key: string; inline?: string }) => ({ url: `https://get/${a.key}?${a.inline}`, expiresInSeconds: 60 })),
    head: jest.fn(async () => ("head" in opts ? opts.head : { size: MP4.length, first: MP4.subarray(0, 64) })),
    // The video is sealed by a copy INSIDE storage — never read into memory.
    copy: jest.fn(async () => ("head" in opts ? opts.head !== null : true)),
    delete: jest.fn(async () => undefined),
    download: jest.fn(async () => {
      throw new Error("download must not be called for a video — it would hold the whole file in memory");
    }),
  };
  const db = {
    runAsTenant: <T,>(_c: unknown, fn: (t: unknown) => Promise<T>) => fn(tx),
    runAsTenantReadOnly: <T,>(_c: unknown, fn: (t: unknown) => Promise<T>) => fn(tx),
  };
  const svc = new LmsContentService(
    db as never,
    { record: audit } as never,
    { createRequest: jest.fn(async () => ({ id: "wf" })), submit: jest.fn(), onFinalized: jest.fn() } as never,
    { enqueue: jest.fn(), enqueueMany: jest.fn() } as never,
    storage as never,
    { onFinalized: jest.fn() } as never,
  );
  return { svc, storage, update, pending, row, audit };
}

describe("a lesson video a teacher uploads", () => {
  it("an uploaded video stores NO url — nothing a teacher types becomes a src", () => {
    const { svc } = makeService();
    const body = (svc as unknown as { validateBody: (t: string, b: unknown) => unknown }).validateBody("VIDEO", {
      kind: "VIDEO",
      provider: "UPLOAD",
      url: "https://evil.example/x.mp4",
      description: " Watch before class ",
    });
    expect(body).toEqual({ kind: "VIDEO", provider: "UPLOAD", description: "Watch before class" });
  });

  it("presign takes an MP4 within the recording ceiling and writes the upload down", async () => {
    const { svc, storage, pending } = makeService();
    await svc.presignUpload(teacher as never, "c-1", { fileName: "lesson.mp4", contentType: "video/mp4", sizeBytes: 50_000_000 });
    expect(storage.presignUpload).toHaveBeenCalledWith(expect.objectContaining({ contentType: "video/mp4" }));
    expect(pending.create).toHaveBeenCalledWith({ data: expect.objectContaining({ purpose: "LMS_CONTENT_FILE" }) });
  });

  it("presign refuses a non-MP4, an oversized file, and a YouTube video item", async () => {
    await expect(makeService().svc.presignUpload(teacher as never, "c-1", { fileName: "x.pdf", contentType: "application/pdf", sizeBytes: 10 })).rejects.toThrow(/MP4/);
    await expect(makeService().svc.presignUpload(teacher as never, "c-1", { fileName: "x.mp4", contentType: "video/mp4", sizeBytes: MAX_RECORDING_BYTES + 1 })).rejects.toThrow(/720p/);
    await expect(makeService({ provider: "YOUTUBE" }).svc.presignUpload(teacher as never, "c-1", { fileName: "x.mp4", contentType: "video/mp4", sizeBytes: 10 })).rejects.toThrow(/uploaded video takes a file/);
  });

  it("confirm checks size and first bytes WITHOUT reading the whole video, records the size and crosses the upload off", async () => {
    const { svc, storage, update, pending } = makeService();
    const dto = await svc.confirmUpload(teacher as never, "c-1");
    expect(storage.download).not.toHaveBeenCalled();
    // Sealed by a copy INSIDE storage, checked on the copy: pupils play the
    // video that was looked at, which no upload link can overwrite.
    expect(storage.copy).toHaveBeenCalledWith({ from: "lms/S/c-1/123_lesson.mp4", to: "lms/S/c-1/123_lesson.mp4.sealed", contentType: "video/mp4" });
    expect(storage.head).toHaveBeenCalledWith("lms/S/c-1/123_lesson.mp4.sealed", 64);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { fileUploaded: true, fileSizeBytes: MP4.length, fileKey: "lms/S/c-1/123_lesson.mp4.sealed" } }));
    expect(pending.deleteMany).toHaveBeenCalledWith({ where: { fileKey: "lms/S/c-1/123_lesson.mp4" } });
    expect(dto.fileReady).toBe(true);
  });

  it("confirm refuses bytes that are not an MP4, an oversized file, and nothing at all", async () => {
    await expect(makeService({ head: { size: NOT_MP4.length, first: NOT_MP4 } }).svc.confirmUpload(teacher as never, "c-1")).rejects.toThrow(/not an MP4/);
    await expect(makeService({ head: { size: MAX_RECORDING_BYTES + 1, first: MP4 } }).svc.confirmUpload(teacher as never, "c-1")).rejects.toThrow(/720p/);
    await expect(makeService({ head: null }).svc.confirmUpload(teacher as never, "c-1")).rejects.toThrow(/No video has arrived/);
  });

  it("an uploaded-video item cannot go for approval with no file", async () => {
    const { svc } = makeService({ fileUploaded: false });
    await expect(svc.submitForApproval(teacher as never, "c-1")).rejects.toThrow(/Upload the video first/);
  });

  it("playback is a signed INLINE video/mp4 link for a ready file, and every play is audited", async () => {
    const { svc, audit } = makeService({ status: "PUBLISHED", fileUploaded: true });
    const out = await svc.videoUrl(teacher as never, "c-1");
    expect(out.url).toContain("video/mp4");
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: "lms.content.video.play" }), expect.anything());
  });

  it("there is nothing to play before the file is ready, or on a YouTube item", async () => {
    await expect(makeService({ fileUploaded: false }).svc.videoUrl(teacher as never, "c-1")).rejects.toThrow(/No video available/);
    await expect(makeService({ provider: "YOUTUBE", fileUploaded: true }).svc.videoUrl(teacher as never, "c-1")).rejects.toThrow(/No video available/);
  });
});
