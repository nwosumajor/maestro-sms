// =============================================================================
// Batch 3 of the Claude Security scan (2026-10-14): who may see or change what
// =============================================================================
// Each case is one finding. Route gates are read from the REAL controllers by
// the shared extractor; service rules are driven with doubles.
// =============================================================================

import { NotFoundException } from "@nestjs/common";
import { apiRoutes } from "../support/api-routes";
import { TaskService } from "../../src/task/task.service";
import { FormService } from "../../src/form/form.service";
import { PrivacyService } from "../../src/privacy/privacy.service";
import { DocumentsService } from "../../src/documents/documents.service";
import { TransportService } from "../../src/transport/transport.service";
import { SyllabusService } from "../../src/lms/syllabus.service";
import { FAMILY_DISCLOSED_COMPLAINT_STATUSES } from "../../src/discipline/discipline.service";

const SCHOOL = "11111111-1111-1111-1111-111111111111";
const P = (userId: string, roles: string[], permissions: string[] = []) => ({ schoolId: SCHOOL, userId, roles, permissions });
const run = (tx: unknown) => ({
  runAsTenant: async (_c: unknown, fn: (t: unknown) => unknown) => fn(tx),
  runAsTenantReadOnly: async (_c: unknown, fn: (t: unknown) => unknown) => fn(tx),
});

describe("route gates", () => {
  const routes = apiRoutes();
  const gate = (method: string, path: RegExp) => {
    const r = routes.find((x) => x.method === method && path.test(x.path));
    expect(r).toBeDefined();
    return r!.permissions.join(",");
  };
  it("F75: the academic calendar's deletes and session edit need academic.manage", () => {
    expect(gate("DELETE", /^\/academic\/sessions\/:[^/]+$/)).toMatch(/ACADEMIC_MANAGE/);
    expect(gate("DELETE", /^\/academic\/terms\/:[^/]+$/)).toMatch(/ACADEMIC_MANAGE/);
    expect(gate("PUT", /^\/academic\/sessions\/:[^/]+$/)).toMatch(/ACADEMIC_MANAGE/);
  });
  it("F76: copying subject teachers to arms needs subject.manage", () => {
    expect(gate("POST", /^\/classes\/:[^/]+\/subjects\/copy-to-arms$/)).toMatch(/SUBJECT_MANAGE/);
  });
  it("F17: the cover list (approved leave) is for those who assign cover, not pupils", () => {
    expect(gate("GET", /^\/timetable\/cover$/)).toMatch(/TIMETABLE_WRITE/);
  });
  it("F23: adding an admin to an existing school is owner-only", () => {
    expect(gate("POST", /^\/operator\/tenants\/:[^/]+\/admins$/)).toMatch(/PLATFORM_USER_CREDENTIALS/);
  });
});

describe("F77 — a task attachment is for its assignee and its creator", () => {
  const build = () => {
    const tx = {
      task: { findFirst: jest.fn(async () => ({ id: "t1", createdById: "creator" })), update: jest.fn() },
      taskAssignment: {
        findFirst: jest.fn(async ({ where }: { where: { id?: string; assigneeId?: string } }) =>
          where.assigneeId && where.assigneeId !== "assignee" ? null : { id: "a1", assigneeId: "assignee", attachmentKey: "k" },
        ),
      },
    };
    const svc = new TaskService(run(tx) as never, { record: jest.fn() } as never, { presignDownload: async () => ({ url: "u" }) } as never);
    return { svc, tx };
  };
  it("another teacher holding task.assign gets 404", async () => {
    const { svc } = build();
    await expect(svc.downloadAttachment(P("other", ["teacher"], ["task.assign"]) as never, "t1", "a1")).rejects.toBeInstanceOf(NotFoundException);
  });
  it("the assignee and the creator get the file", async () => {
    const { svc } = build();
    await expect(svc.downloadAttachment(P("assignee", ["teacher"]) as never, "t1", "a1")).resolves.toEqual({ url: "u" });
    await expect(svc.downloadAttachment(P("creator", ["teacher"]) as never, "t1", "a1")).resolves.toEqual({ url: "u" });
  });
  it("nobody but the creator changes a task's status, and an outsider gets 404", async () => {
    const { svc, tx } = build();
    await expect(svc.setStatus(P("other", ["teacher"], ["task.assign"]) as never, "t1", "COMPLETED")).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.setStatus(P("assignee", ["teacher"], ["task.assign"]) as never, "t1", "COMPLETED")).rejects.toMatchObject({ status: 403 });
    expect(tx.task.update).not.toHaveBeenCalled();
  });
});

describe("F30 — a form's responses are for its creator and leadership", () => {
  const form = { id: "f1", createdById: "creator", anonymous: false, status: "OPEN", audience: "STAFF", title: "t", description: null, fields: [], createdAt: new Date() };
  const svc = () =>
    new FormService(
      run({ form: { findFirst: async () => form }, formResponse: { findMany: async () => [] }, user: { findMany: async () => [] } }) as never,
      { record: jest.fn() } as never,
    );
  it("another teacher holding form.manage is refused", async () => {
    await expect(svc().responses(P("teacher-2", ["teacher"], ["form.manage"]) as never, "f1")).rejects.toMatchObject({ status: 403 });
  });
  it("the creator and the principal may read them", async () => {
    await expect(svc().responses(P("creator", ["teacher"], ["form.manage"]) as never, "f1")).resolves.toEqual([]);
    await expect(svc().responses(P("head", ["principal"], ["form.manage"]) as never, "f1")).resolves.toEqual([]);
  });
});

describe("F10 — the NDPR student export is for pupils", () => {
  it("a school_admin passing a TEACHER's id gets 404, before anything is collected", async () => {
    const svc = Object.assign(Object.create(PrivacyService.prototype), {}) as PrivacyService;
    const tx = { user: { findFirst: jest.fn(async () => null) }, parentChild: { findFirst: jest.fn() } };
    await expect(
      (svc as unknown as { assertCanAccess(t: unknown, p: unknown, id: string): Promise<void> }).assertCanAccess(tx, P("admin", ["school_admin"]), "teacher-id"),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(tx.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "teacher-id" }) }));
  });
});

describe("F28 — the family overview discloses what the discipline module discloses", () => {
  it("is the DECIDED statuses only", () => {
    expect([...FAMILY_DISCLOSED_COMPLAINT_STATUSES]).toEqual(["RESOLVED", "DISMISSED"]);
  });
});

describe("F14/F26/F36 — documents", () => {
  const svcWith = (tx: unknown) => new DocumentsService(run(tx) as never, { record: jest.fn() } as never, {} as never, { enqueue: jest.fn() } as never);
  it("F14: a teacher of the pupil cannot overwrite a document they did not upload", async () => {
    const doc = { id: "d1", studentId: "pupil", staffUserId: null, uploadedById: "office", status: "PENDING", storageKey: "k", type: "REPORT_CARD" };
    const svc = svcWith({ document: { findFirst: async () => doc } });
    // The read rule admits this teacher; the write rule must not.
    jest.spyOn(svc as unknown as { assertCanAccessStudent: () => Promise<void> }, "assertCanAccessStudent").mockResolvedValue(undefined);
    await expect(svc.uploadBytes(P("teacher", ["teacher"]) as never, "d1", Buffer.from("x"))).rejects.toMatchObject({ status: 403 });
  });
  it("F14: a filed document's bytes are never replaced in place", async () => {
    const doc = { id: "d1", studentId: "pupil", staffUserId: null, uploadedById: "office", status: "UPLOADED", storageKey: "k", type: "REPORT_CARD" };
    const svc = svcWith({ document: { findFirst: async () => doc } });
    jest.spyOn(svc as unknown as { assertCanAccessStudent: () => Promise<void> }, "assertCanAccessStudent").mockResolvedValue(undefined);
    await expect(svc.uploadBytes(P("office", ["school_admin"]) as never, "d1", Buffer.from("x"))).rejects.toMatchObject({ status: 409 });
  });
  it("F26: an ADMISSION document is not opened by a teacher of the pupil", async () => {
    const doc = { id: "d1", studentId: "pupil", staffUserId: null, uploadedById: "office", status: "UPLOADED", storageKey: "k", type: "ADMISSION" };
    const svc = svcWith({ document: { findFirst: async () => doc }, parentChild: { findFirst: async () => null } });
    jest.spyOn(svc as unknown as { assertCanAccessStudent: () => Promise<void> }, "assertCanAccessStudent").mockResolvedValue(undefined);
    const requireVisible = (svc as unknown as { requireVisible(t: unknown, p: unknown, id: string): Promise<unknown> }).requireVisible.bind(svc);
    await expect(requireVisible({ document: { findFirst: async () => doc }, parentChild: { findFirst: async () => null } }, P("teacher", ["teacher"]), "d1")).rejects.toBeInstanceOf(NotFoundException);
    await expect(requireVisible({ document: { findFirst: async () => doc } }, P("ja", ["junior_admin"], ["student.profile.write"]), "d1")).resolves.toBe(doc);
  });
  it("F36: the staff-wide list hides staff members' own documents from non-readers", async () => {
    const where: Record<string, unknown>[] = [];
    const svc = svcWith({
      document: { findMany: async ({ where: w }: { where: Record<string, unknown> }) => (where.push(w), []) },
      parentChild: { findMany: async () => [] },
    });
    await svc.listDocuments(P("acct", ["accountant"]) as never);
    expect(where[0]).toMatchObject({ OR: [{ staffUserId: null }, { staffUserId: "acct" }] });
  });
});

describe("F80 — junior_admin reads the fleet but writes none of it", () => {
  it("a boarding record on a route junior_admin does not drive is 404", async () => {
    const svc = Object.create(TransportService.prototype) as TransportService;
    const tx = { transportRoute: { findFirst: async () => ({ id: "r1", vehicleId: "v1" }) }, vehicle: { findFirst: async () => null } };
    const assertRoute = (svc as unknown as { assertRouteInScope(t: unknown, p: unknown, id: string, m?: string): Promise<unknown> }).assertRouteInScope.bind(svc);
    await expect(assertRoute(tx, P("ja", ["junior_admin"]), "r1", "write")).rejects.toBeInstanceOf(NotFoundException);
    await expect(assertRoute(tx, P("ja", ["junior_admin"]), "r1")).resolves.toEqual({ vehicleId: "v1" });
    await expect(assertRoute(tx, P("hd", ["head_driver"]), "r1", "write")).resolves.toEqual({ vehicleId: "v1" });
  });
});

describe("F38 — reading a scheme of work is not writing it", () => {
  it("board (read-only oversight) cannot write a plan it does not teach", async () => {
    const svc = Object.create(SyllabusService.prototype) as SyllabusService;
    const tx = { classSubjectTeacher: { findFirst: async () => null } };
    const assertCanWrite = (svc as unknown as { assertCanWrite(t: unknown, p: unknown, c: string, s: string): Promise<void> }).assertCanWrite.bind(svc);
    await expect(assertCanWrite(tx, P("b", ["board"]), "c1", "s1")).rejects.toBeInstanceOf(NotFoundException);
    await expect(assertCanWrite(tx, P("h", ["principal"]), "c1", "s1")).resolves.toBeUndefined();
  });
});
