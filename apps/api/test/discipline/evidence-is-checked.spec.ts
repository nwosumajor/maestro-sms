// =============================================================================
// Evidence recorded on the caller's word
// =============================================================================
// `confirmEvidence` wrote the row as soon as it was asked: a PUT that failed, a
// file of any type, any size — all recorded as evidence on a child's
// disciplinary case and listed to everyone who could see it. It now goes
// through the shared `verifyUploadedFile` (the same check an approval-request
// attachment gets), and `presignEvidence` refuses a type it does not take
// before anything is uploaded. A refusal records nothing.
// =============================================================================
import { DisciplineService } from "../../src/discipline/discipline.service";
import type { Principal, TenantContext, TenantTx } from "../../src/integrity/integrity.foundation";

const manager: Principal = { schoolId: "S", userId: "head-1", roles: [], permissions: ["discipline.manage", "discipline.file"] };
const KEY = "discipline/S/c-1/123_photo.jpg";
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 1)]);

function makeService(bytes: Buffer | null) {
  const created: unknown[] = [];
  const pending: string[] = [KEY]; // as if this key's link had been issued
  const audits: Array<{ action: string; metadata: Record<string, unknown> }> = [];
  const tx = {
    disciplineComplaint: { findFirst: jest.fn(async () => ({ id: "c-1", againstId: "pupil-9", againstType: "STUDENT" })) },
    disciplineAssignee: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
    disciplineEvidence: { create: jest.fn(async (a: { data: unknown }) => void created.push(a.data)) },
    pendingUpload: {
      create: jest.fn(async (a: { data: { fileKey: string } }) => void pending.push(a.data.fileKey)),
      deleteMany: jest.fn(async (a: { where: { fileKey: string } }) => {
        const i = pending.indexOf(a.where.fileKey);
        if (i >= 0) pending.splice(i, 1);
        return { count: i >= 0 ? 1 : 0 };
      }),
    },
  } as unknown as TenantTx;
  const run = <T>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx);
  const service = new DisciplineService(
    { runAsTenant: run, runAsTenantReadOnly: run } as never,
    { record: jest.fn(async (e: { action: string; metadata: Record<string, unknown> }) => void audits.push(e)) } as never,
    // Modelled on the contract: every real provider can upload and delete, which
    // the seal (F73) uses to move the checked bytes out of the link's reach.
    { presignUpload: jest.fn().mockResolvedValue({ url: "https://put" }), download: jest.fn().mockResolvedValue(bytes), upload: jest.fn(async () => undefined), delete: jest.fn(async () => undefined) } as never,
    { enqueue: jest.fn(), enqueueMany: jest.fn() } as never,
  );
  // The case read-back after a write is not what is under test here.
  jest.spyOn(service as unknown as { complaintDto: () => Promise<unknown> }, "complaintDto").mockResolvedValue({ id: "c-1" });
  return { service, created, audits, pending };
}

describe("a piece of evidence is checked before it is recorded", () => {
  it("records a real JPEG, with what the server found in the audit — and crosses the upload off", async () => {
    const { service, created, audits, pending } = makeService(JPEG);
    await service.confirmEvidence(manager, "c-1", { key: KEY, fileName: "photo.jpg" });
    expect(created).toHaveLength(1);
    // The row names the SEALED copy, never the key the upload link can still write.
    expect(created[0]).toMatchObject({ fileKey: `${KEY}.sealed` });
    expect(pending).toHaveLength(0);
    expect(audits.at(-1)?.metadata).toMatchObject({ contentType: "image/jpeg", sizeBytes: JPEG.length, sha256: expect.any(String) });
  });

  it("refuses an upload that never arrived — recording nothing", async () => {
    const { service, created } = makeService(null);
    await expect(service.confirmEvidence(manager, "c-1", { key: KEY, fileName: "photo.jpg" })).rejects.toThrow(/has not arrived/);
    expect(created).toHaveLength(0);
  });

  it("refuses a file that is not what it claims (an HTML page named .jpg)", async () => {
    const { service, created } = makeService(Buffer.from("<html><script>x</script></html>"));
    await expect(service.confirmEvidence(manager, "c-1", { key: KEY, fileName: "photo.jpg" })).rejects.toThrow(/PDF, JPEG photo or PNG image/);
    expect(created).toHaveLength(0);
  });

  it("refuses a type it does not take before anything is uploaded", async () => {
    const { service } = makeService(null);
    await expect(service.presignEvidence(manager, "c-1", { fileName: "run.exe", contentType: "application/x-msdownload", sizeBytes: 1_000 })).rejects.toThrow(/Please choose a PDF/);
    await expect(service.presignEvidence(manager, "c-1", { fileName: "huge.pdf", contentType: "application/pdf", sizeBytes: 50 * 1024 * 1024 })).rejects.toThrow(/limit is 10 MB/);
  });

  it("refuses a key minted for another case", async () => {
    const { service } = makeService(JPEG);
    await expect(service.confirmEvidence(manager, "c-1", { key: "discipline/S/c-2/1_x.jpg", fileName: "x.jpg" })).rejects.toThrow(/does not match this complaint/);
  });
});
