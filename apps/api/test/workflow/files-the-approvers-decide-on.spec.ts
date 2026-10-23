/**
 * Files the initiator attaches to an approval request, for the approvers to see.
 *
 * What is pinned here, each driven through the real WorkflowService:
 *   - WHO may read a request (and therefore its files): initiator, reviewer,
 *     current-stage holder, past approver — an outsider gets a 404;
 *   - files can be added/removed only by the initiator, only while the request
 *     is a DRAFT or sent back — FROZEN under review, re-checked inside the write;
 *   - the server reads the bytes: not arrived / too big / not what they claim
 *     are refused, and the stored type is the SNIFFED one;
 *   - a decision records the hashes of the files it was made on;
 *   - opening a file is audited and served inline only as the sniffed type.
 *
 * The double honours `where` on every model it serves, so a service that
 * stopped filtering by request would fail here.
 */
import { createHash } from "node:crypto";
import type { Principal } from "../../src/integrity/integrity.foundation";
import { WorkflowService } from "../../src/workflow/workflow.service";

const REQ = "11111111-1111-1111-1111-111111111111";
const OTHER_REQ = "22222222-2222-2222-2222-222222222222";
const PDF = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(200, 0x20)]);
const NOT_A_PDF = Buffer.from("<html><script>alert(1)</script></html>");

type Row = {
  id: string;
  schoolId: string;
  initiatorId: string;
  state: string;
  type: string;
  title: string;
  payload: unknown;
  stages: unknown;
  currentStage: number;
  approvals: unknown;
  createdAt: Date;
};
type Att = {
  id: string;
  schoolId: string;
  requestId: string;
  uploadedById: string;
  fileKey: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  createdAt: Date;
};

const P = (userId: string, permissions: string[] = []): Principal =>
  ({ schoolId: "S", userId, roles: ["teacher"], permissions }) as unknown as Principal;

function harness(opts: { state?: string; type?: string; stages?: unknown; approvals?: unknown; files?: Record<string, Buffer> } = {}) {
  const req: Row = {
    id: REQ,
    schoolId: "S",
    initiatorId: "maker",
    state: opts.state ?? "DRAFT",
    type: opts.type ?? "STAFF_REQUEST",
    title: "Travel",
    payload: {},
    stages: opts.stages ?? [
      { key: "HEAD", label: "Head teacher", permission: "workflow.review.head" },
      { key: "PRINCIPAL", label: "Principal (final)", permission: "workflow.review.principal" },
    ],
    currentStage: 0,
    approvals: opts.approvals ?? [],
    createdAt: new Date("2026-10-01T00:00:00Z"),
  };
  const atts: Att[] = [];
  const files = opts.files ?? {};
  const audits: Array<{ action: string; metadata: Record<string, unknown> }> = [];
  const pending: Array<{ fileKey: string; purpose: string }> = [];
  const presigned: Array<{ key: string; inline?: string }> = [];
  const matches = (a: Att, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) =>
      v && typeof v === "object" && "in" in (v as object)
        ? ((v as { in: string[] }).in).includes((a as unknown as Record<string, string>)[k])
        : (a as unknown as Record<string, unknown>)[k] === v,
    );
  const tx = {
    workflowRequest: {
      findFirst: async ({ where }: { where: { id: string } }) => (where.id === req.id ? { ...req } : null),
      updateMany: async ({ where, data }: { where: { id: string; state: string }; data: Partial<Row> }) => {
        if (where.id !== req.id || where.state !== req.state) return { count: 0 };
        Object.assign(req, data);
        return { count: 1 };
      },
    },
    workflowAttachment: {
      findMany: async ({ where }: { where: Record<string, unknown> }) => atts.filter((a) => matches(a, where)),
      findFirst: async ({ where }: { where: Record<string, unknown> }) => atts.find((a) => matches(a, where)) ?? null,
      count: async ({ where }: { where: Record<string, unknown> }) => atts.filter((a) => matches(a, where)).length,
      create: async ({ data }: { data: Omit<Att, "id" | "createdAt"> }) => {
        const row = { ...data, id: `att-${atts.length + 1}`, createdAt: new Date() };
        atts.push(row);
        return row;
      },
      delete: async ({ where }: { where: { id: string } }) => {
        const i = atts.findIndex((a) => a.id === where.id);
        return atts.splice(i, 1)[0];
      },
      groupBy: async () => [],
    },
    workflowAuditLog: { findMany: async () => [], create: async () => ({}) },
    pendingUpload: {
      create: async ({ data }: { data: { fileKey: string; purpose: string } }) => void pending.push(data),
      deleteMany: async ({ where }: { where: { fileKey: string } }) => {
        const before = pending.length;
        for (let i = pending.length - 1; i >= 0; i--) if (pending[i].fileKey === where.fileKey) pending.splice(i, 1);
        return { count: before - pending.length };
      },
    },
    user: {
      findMany: async () => [{ id: "maker", name: "Maker" }],
      findFirst: async () => ({ id: "x", name: "Maker" }),
    },
  };
  const db = { runAsTenant: async (_c: unknown, fn: (t: unknown) => unknown) => fn(tx), runAsTenantReadOnly: async (_c: unknown, fn: (t: unknown) => unknown) => fn(tx) };
  const storage = {
    presignUpload: async ({ key }: { key: string }) => ({ url: `https://put/${key}` }),
    presignDownload: async (a: { key: string; inline?: string }) => {
      presigned.push(a);
      return { url: `https://get/${a.key}` };
    },
    download: async (key: string) => files[key] ?? null,
    // The seal (F73) writes the checked bytes under a new key and drops the old.
    upload: async ({ key, body }: { key: string; body: Buffer }) => void (files[key] = body),
    delete: async (key: string) => void delete files[key],
  };
  const audit = { record: async (e: { action: string; metadata: Record<string, unknown> }) => void audits.push(e) };
  const svc = new WorkflowService(
    db as never,
    { runFinalized: async () => undefined, runCommitted: async () => undefined } as never,
    { enqueueMany: async () => undefined } as never,
    storage as never,
    audit as never,
  );
  return { svc, req, atts, audits, presigned, files, pending };
}

const key = (name: string) => `workflow/S/${REQ}/k_${name}`;

describe("who may read a request — and therefore its files", () => {
  const cases: Array<[string, Principal, boolean]> = [
    ["the initiator", P("maker"), true],
    ["a general reviewer", P("rev", ["workflow.review"]), true],
    ["the current stage's holder, without workflow.review (an elevation grant)", P("head", ["workflow.review.head"]), true],
    ["somebody holding only a LATER stage", P("prin", ["workflow.review.principal"]), false],
    ["an outsider", P("nosy", ["workflow.create"]), false],
  ];
  it.each(cases)("%s", async (_label, who, allowed) => {
    const { svc } = harness({ state: "PENDING_REVIEW" });
    const read = svc.getRequest(who, REQ);
    if (allowed) await expect(read).resolves.toMatchObject({ id: REQ });
    else await expect(read).rejects.toThrow(/Request not found/);
  });

  it("someone who already decided a stage can still read it", async () => {
    const { svc } = harness({
      state: "PENDING_REVIEW",
      approvals: [{ stageKey: "HEAD", approverId: "past", at: "2026-10-02T00:00:00Z" }],
    });
    await expect(svc.getRequest(P("past"), REQ)).resolves.toMatchObject({ id: REQ });
  });
});

describe("adding a file", () => {
  it("refuses anyone but the initiator — as not found", async () => {
    const { svc } = harness();
    await expect(svc.presignAttachment(P("rev", ["workflow.review"]), REQ, { fileName: "a.pdf", contentType: "application/pdf", sizeBytes: 100 })).rejects.toThrow(/not found/i);
  });

  it("refuses once the request is under review — the approvers decide on the files as they are", async () => {
    const { svc } = harness({ state: "PENDING_REVIEW" });
    await expect(svc.presignAttachment(P("maker"), REQ, { fileName: "a.pdf", contentType: "application/pdf", sizeBytes: 100 })).rejects.toThrow(/before the request is submitted/);
  });

  it("is allowed again when the request is sent back for revision", async () => {
    const { svc } = harness({ state: "REVISION_REQUESTED" });
    await expect(svc.presignAttachment(P("maker"), REQ, { fileName: "a.pdf", contentType: "application/pdf", sizeBytes: 100 })).resolves.toMatchObject({ key: expect.stringMatching(new RegExp(`^workflow/S/${REQ}/`)) });
  });

  it("refuses a claimed type it does not take, and a claimed size over the limit, before any upload", async () => {
    const { svc } = harness();
    await expect(svc.presignAttachment(P("maker"), REQ, { fileName: "a.exe", contentType: "application/x-msdownload", sizeBytes: 100 })).rejects.toThrow(/PDF, JPEG photo or PNG image/);
    await expect(svc.presignAttachment(P("maker"), REQ, { fileName: "a.pdf", contentType: "application/pdf", sizeBytes: 40 * 1024 * 1024 })).rejects.toThrow(/limit is 10 MB/);
  });

  it("confirms only once the server has READ the bytes, and stores the type they ARE", async () => {
    const { svc, atts, audits } = harness({ files: { [key("note.pdf")]: PDF } });
    const dto = await svc.confirmAttachment(P("maker"), REQ, { key: key("note.pdf"), fileName: "note.pdf" });
    expect(dto).toMatchObject({ contentType: "application/pdf", sizeBytes: PDF.length });
    expect(dto.sha256).toBe(createHash("sha256").update(PDF).digest("hex"));
    expect(atts).toHaveLength(1);
    expect(audits.map((a) => a.action)).toContain("workflow.attachment.add");
  });

  it("refuses a file that never arrived, and one that is not what it claims — recording nothing", async () => {
    const { svc, atts } = harness({ files: { [key("fake.pdf")]: NOT_A_PDF } });
    await expect(svc.confirmAttachment(P("maker"), REQ, { key: key("missing.pdf"), fileName: "missing.pdf" })).rejects.toThrow(/has not arrived/);
    await expect(svc.confirmAttachment(P("maker"), REQ, { key: key("fake.pdf"), fileName: "fake.pdf" })).rejects.toThrow(/not a PDF/);
    expect(atts).toHaveLength(0);
  });

  it("refuses a key minted for ANOTHER request", async () => {
    const { svc } = harness();
    await expect(svc.confirmAttachment(P("maker"), REQ, { key: `workflow/S/${OTHER_REQ}/k_x.pdf`, fileName: "x.pdf" })).rejects.toThrow(/does not belong to this request/);
  });

  it("re-checks the freeze INSIDE the write — a request submitted while the bytes were read gets no file", async () => {
    const h = harness({ files: { [key("late.pdf")]: PDF } });
    const storage = (h.svc as unknown as { storage: { download: (k: string) => Promise<Buffer | null> } }).storage;
    const realDownload = storage.download;
    storage.download = async (k: string) => {
      h.req.state = "PENDING_REVIEW"; // submitted mid-upload
      return realDownload(k);
    };
    await expect(h.svc.confirmAttachment(P("maker"), REQ, { key: key("late.pdf"), fileName: "late.pdf" })).rejects.toThrow(/before the request is submitted/);
    expect(h.atts).toHaveLength(0);
  });

  it("caps a request at five files", async () => {
    const files = Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [key(`${n}.pdf`), PDF]));
    const { svc } = harness({ files });
    for (const n of [1, 2, 3, 4, 5]) await svc.confirmAttachment(P("maker"), REQ, { key: key(`${n}.pdf`), fileName: `${n}.pdf` });
    await expect(svc.confirmAttachment(P("maker"), REQ, { key: key("6.pdf"), fileName: "6.pdf" })).rejects.toThrow(/at most 5 files/);
  });
});

describe("an upload that is never finished can be found", () => {
  it("issuing a link writes it down; confirming the file crosses it off", async () => {
    const h = harness();
    const { key: k } = await h.svc.presignAttachment(P("maker"), REQ, { fileName: "a.pdf", contentType: "application/pdf", sizeBytes: PDF.length });
    expect(h.pending).toEqual([expect.objectContaining({ fileKey: k, purpose: "WORKFLOW_ATTACHMENT" })]);
    h.files[k] = PDF;
    await h.svc.confirmAttachment(P("maker"), REQ, { key: k, fileName: "a.pdf" });
    expect(h.pending).toHaveLength(0);
  });

  it("a REFUSED confirm leaves it written down, for the sweep to remove", async () => {
    const h = harness();
    const { key: k } = await h.svc.presignAttachment(P("maker"), REQ, { fileName: "a.pdf", contentType: "application/pdf", sizeBytes: 50 });
    h.files[k] = NOT_A_PDF;
    await expect(h.svc.confirmAttachment(P("maker"), REQ, { key: k, fileName: "a.pdf" })).rejects.toThrow(/not a PDF/);
    expect(h.pending.map((x) => x.fileKey)).toEqual([k]);
  });
});

describe("removing and opening a file", () => {
  it("removal is the initiator's, and frozen under review", async () => {
    const h = harness({ files: { [key("a.pdf")]: PDF } });
    const a = await h.svc.confirmAttachment(P("maker"), REQ, { key: key("a.pdf"), fileName: "a.pdf" });
    h.req.state = "PENDING_REVIEW";
    await expect(h.svc.removeAttachment(P("maker"), REQ, a.id)).rejects.toThrow(/before the request is submitted/);
    h.req.state = "REVISION_REQUESTED";
    await expect(h.svc.removeAttachment(P("maker"), REQ, a.id)).resolves.toEqual({ removed: true });
    expect(h.atts).toHaveLength(0);
    expect(h.audits.map((x) => x.action)).toContain("workflow.attachment.remove");
  });

  it("opening is audited and served inline as the SNIFFED type; an outsider gets a 404 and no audit", async () => {
    const h = harness({ files: { [key("a.pdf")]: PDF } });
    const a = await h.svc.confirmAttachment(P("maker"), REQ, { key: key("a.pdf"), fileName: "a.pdf" });
    h.req.state = "PENDING_REVIEW";
    const before = h.audits.length;
    await expect(h.svc.attachmentUrl(P("nosy"), REQ, a.id)).rejects.toThrow(/not found/i);
    expect(h.audits.length).toBe(before);
    await h.svc.attachmentUrl(P("head", ["workflow.review.head"]), REQ, a.id);
    // What is served is the sealed copy, never the key the upload link can reach (F73).
    expect(h.presigned.at(-1)).toMatchObject({ key: `${key("a.pdf")}.sealed`, inline: "application/pdf" });
    expect(h.audits.at(-1)).toMatchObject({ action: "workflow.attachment.read" });
  });
});

describe("six years after the decision", () => {
  it("a decided request states when its files will be removed", async () => {
    const h = harness({ state: "APPROVED" });
    (h.req as Row & { updatedAt?: Date }).updatedAt = new Date("2026-10-01T09:00:00Z");
    const d = await h.svc.getRequest(P("maker"), REQ);
    expect(new Date(d.attachmentsRetainUntil!).toISOString()).toBe("2032-10-01T09:00:00.000Z");
  });

  it("an undecided one states none", async () => {
    const h = harness({ state: "PENDING_REVIEW" });
    expect((await h.svc.getRequest(P("maker"), REQ)).attachmentsRetainUntil).toBeNull();
  });

  it("opening a file the retention sweep removed is GONE, and says when and why", async () => {
    const h = harness({ files: { [key("old.pdf")]: PDF } });
    const a = await h.svc.confirmAttachment(P("maker"), REQ, { key: key("old.pdf"), fileName: "old.pdf" });
    (h.atts[0] as Att & { bytesRemovedAt?: Date }).bytesRemovedAt = new Date("2032-10-02T00:00:00Z");
    await expect(h.svc.attachmentUrl(P("maker"), REQ, a.id)).rejects.toThrow(/removed on 2032-10-02, 6 years after the request was decided/);
  });
});

describe("a decision records the files it was made on", () => {
  it("the stage approval carries every attachment's hash", async () => {
    const h = harness({ files: { [key("a.pdf")]: PDF } });
    const a = await h.svc.confirmAttachment(P("maker"), REQ, { key: key("a.pdf"), fileName: "a.pdf" });
    h.req.state = "PENDING_REVIEW";
    await h.svc.review(P("head", ["workflow.review", "workflow.review.head"]), REQ, "APPROVE");
    const approvals = h.req.approvals as Array<{ approverId: string; attachmentHashes?: string[] }>;
    expect(approvals.find((x) => x.approverId === "head")?.attachmentHashes).toEqual([a.sha256]);
    const detail = await h.svc.getRequest(P("maker"), REQ);
    expect(detail.stages[0].decidedBy?.attachmentHashes).toEqual([a.sha256]);
    expect(detail.attachments.map((x) => x.sha256)).toEqual([a.sha256]);
    expect(detail.canEditAttachments).toBe(false);
  });
});

describe("a sick note is for the people deciding the leave, not every reviewer", () => {
  // A LEAVE request's file is health data. The request itself stays readable
  // by school-wide reviewers and the board's veto; its FILE is not.
  async function leaveWithNote(approvals: unknown = []) {
    const h = harness({ type: "LEAVE", files: { [key("note.pdf")]: PDF }, approvals });
    const a = await h.svc.confirmAttachment(P("maker"), REQ, { key: key("note.pdf"), fileName: "hospital-letter.pdf" });
    h.req.state = "PENDING_REVIEW";
    return { h, a };
  }
  const opens = async (who: Principal, approvals: unknown = []) => {
    const { h, a } = await leaveWithNote(approvals);
    return h.svc.attachmentUrl(who, REQ, a.id).then(() => true, () => false);
  };

  it("the applicant can open it", async () => expect(await opens(P("maker"))).toBe(true));
  it("whoever is deciding the CURRENT stage can open it", async () =>
    expect(await opens(P("head", ["workflow.review", "workflow.review.head"]))).toBe(true));
  it("HR (hr.leave.manage) can open it", async () =>
    expect(await opens(P("hr", ["workflow.review", "hr.leave.manage"]))).toBe(true));
  it("someone who already decided a stage of THIS leave can open it", async () =>
    expect(await opens(P("past", ["workflow.review"]), [{ stageKey: "HEAD", approverId: "past", at: "2026-10-02T00:00:00Z" }])).toBe(true));
  it("a school-wide reviewer OUTSIDE the chain cannot — 404", async () =>
    expect(await opens(P("admin", ["workflow.review"]))).toBe(false));
  it("the board's oversight veto cannot", async () => expect(await opens(P("board", ["workflow.veto"]))).toBe(false));
  it("a later stage's holder cannot while it is not yet theirs", async () =>
    expect(await opens(P("prin", ["workflow.review", "workflow.review.principal"]))).toBe(false));

  it("the restricted reader still SEES that a file exists — but not its name", async () => {
    const { h } = await leaveWithNote();
    const d = await h.svc.getRequest(P("admin", ["workflow.review"]), REQ);
    expect(d.attachments).toEqual([]);
    expect(d.attachmentsRestricted).toBe(true);
    expect(JSON.stringify(d)).not.toContain("hospital-letter");
  });

  it("other request types keep the request's own read rule", async () => {
    const h = harness({ files: { [key("r.pdf")]: PDF } });
    const a = await h.svc.confirmAttachment(P("maker"), REQ, { key: key("r.pdf"), fileName: "receipt.pdf" });
    h.req.state = "PENDING_REVIEW";
    await expect(h.svc.attachmentUrl(P("admin", ["workflow.review"]), REQ, a.id)).resolves.toBeTruthy();
  });
});
