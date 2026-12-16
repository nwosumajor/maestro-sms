// =============================================================================
// Batch 3, continued: CBT results and close, operator directory, and the
// source-anchored properties of the larger paths (F25, F27, F37, F39).
// =============================================================================

import { NotFoundException } from "@nestjs/common";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stripComments } from "../support/strip-comments";
import { CbtService } from "../../src/cbt/cbt.service";
import { OperatorUserService } from "../../src/operator/operator-user.service";

const SCHOOL = "11111111-1111-1111-1111-111111111111";
const P = (userId: string, roles: string[], permissions: string[] = []) => ({ schoolId: SCHOOL, userId, roles, permissions });
const run = (tx: unknown) => ({ runAsTenant: async (_c: unknown, fn: (t: unknown) => unknown) => fn(tx) });
const src = (rel: string) => stripComments(readFileSync(join(__dirname, "../../src", rel), "utf8"));

describe("F15 — an exam's results are for the people who may touch its bank", () => {
  it("another teacher with cbt.manage gets 404, and no sitting is read", async () => {
    const sittings = jest.fn();
    const tx = {
      cbtExam: { findFirst: async () => ({ id: "e1", bankId: "b1", durationMinutes: 30, endAt: new Date() }) },
      cbtQuestionBank: { findFirst: async () => ({ id: "b1", createdById: "author", subjectId: null }) },
      cbtSitting: { findMany: sittings },
    };
    const svc = Object.assign(Object.create(CbtService.prototype), { db: run(tx) }) as CbtService;
    await expect(svc.examResults(P("teacher-2", ["teacher"], ["cbt.manage"]) as never, "e1")).rejects.toBeInstanceOf(NotFoundException);
    expect(sittings).not.toHaveBeenCalled();
  });
});

describe("F15 (console) — a teacher lists only the exams whose bank they may touch", () => {
  it("scopes the staff list by bank for anyone not school-wide", async () => {
    const where: Record<string, unknown>[] = [];
    const tx = {
      classSubjectTeacher: { findMany: async () => [{ subjectId: "maths" }] },
      cbtExam: { findMany: async ({ where: w }: { where: Record<string, unknown> }) => (where.push(w), []), count: async () => 0 },
    };
    const svc = Object.assign(Object.create(CbtService.prototype), { db: run(tx) }) as CbtService;
    await svc.listExams(P("t1", ["teacher"], ["cbt.manage"]) as never, true).catch(() => undefined);
    expect(where[0]).toMatchObject({ bank: { OR: [{ createdById: "t1" }, { subjectId: { in: ["maths"] } }] } });
  });
});

describe("F78 — closing an exam closes every open sitting", () => {
  it("finalizes each IN_PROGRESS sitting in the close's own transaction", async () => {
    const tx = {
      cbtExam: { findFirst: async () => ({ id: "e1", createdById: "t1", status: "PUBLISHED" }), updateMany: async () => ({ count: 1 }) },
      cbtSitting: { findMany: async () => [{ id: "s1" }, { id: "s2" }] },
    };
    const finalize = jest.fn(async () => undefined);
    const svc = Object.assign(Object.create(CbtService.prototype), {
      db: run(tx),
      finalize,
      log: jest.fn(),
      toExamDto: jest.fn(async () => ({})),
      assertNotAPlatformExam: () => undefined,
    }) as CbtService;
    await svc.setExamStatus(P("t1", ["teacher"], ["cbt.manage"]) as never, "e1", "CLOSED");
    expect(finalize.mock.calls.map((c) => (c as unknown[])[2])).toEqual(["s1", "s2"]);
  });

  it("answering and releasing the key both refuse while the exam is not open / someone is still in", () => {
    const cbt = src("cbt/cbt.service.ts");
    // answer, answerTheory, and the offline sync — every way an answer reaches a sitting.
    expect(cbt.match(/if \(exam\.status !== "PUBLISHED"\) throw new ConflictException\("This exam has been closed"\)/g) ?? []).toHaveLength(3);
    const from = cbt.indexOf("async requestAnswerRelease");
    const release = cbt.slice(from, cbt.indexOf('answerRelease: "REQUESTED"', from));
    expect(release.length).toBeGreaterThan(100);
    expect(release).toMatch(/cbtSitting\.count\(\{ where: \{ examId, status: "IN_PROGRESS" \} \}\)/);
  });
});

describe("F40 — the support directory leaves pupils and guardians out", () => {
  const build = () => {
    const where: Record<string, unknown>[] = [];
    const client = {
      school: { findFirst: jest.fn(async () => ({ id: SCHOOL })) },
      user: { findMany: jest.fn(async ({ where: w }: { where: Record<string, unknown> }) => (where.push(w), [])) },
    };
    const svc = Object.assign(Object.create(OperatorUserService.prototype), {
      client: () => client,
      auditInOperatorTenant: jest.fn(),
    }) as OperatorUserService;
    return { svc, where, client };
  };
  it("without platform.student.read, student and parent accounts are excluded", async () => {
    const { svc, where, client } = build();
    await svc.listUsers(P("mgr", ["manager_admin"], ["platform.user.read"]) as never, SCHOOL);
    expect(where[0]).toHaveProperty("NOT");
    expect(JSON.stringify(where[0].NOT)).toMatch(/student.*parent/);
    expect(client.school.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ isPlatform: false }) }));
  });
  it("the owner (platform.student.read) still sees everyone", async () => {
    const { svc, where } = build();
    await svc.listUsers(P("owner", ["super_admin"], ["platform.user.read", "platform.student.read"]) as never, SCHOOL);
    expect(where[0]).not.toHaveProperty("NOT");
  });
});

describe("source-anchored properties of the larger paths", () => {
  it("F25: the attestation is issued only when no mark of the term is unpublished", () => {
    const rc = src("reportcards/reportcard.service.ts");
    const at = rc.indexOf("this.attestations.issueInTx(");
    const guard = rc.lastIndexOf("draftMarks === 0", at);
    expect(guard).toBeGreaterThan(-1);
    expect(at - guard).toBeLessThan(80);
  });

  it("F27: all four grading doors ask who owns the SUBJECT", () => {
    const lms = src("lms/lms-content.service.ts");
    for (const m of ["async listQuizAttempts(", "async gradeQuizEssays(", "async listSubmissions(", "async gradeSubmission("]) {
      const body = lms.slice(lms.indexOf(m), lms.indexOf(m) + 1500);
      expect(body).toMatch(/mayUseSubject\(tx, p, (row|content)\.classId, (row|content)\.subjectId|assertMayUseSubject\(tx, p, (row|content)\.classId, (row|content)\.subjectId/);
    }
  });

  it("F37: a chosen class narrows the reader's classes, never replaces them", () => {
    const lms = src("lms/lms-content.service.ts");
    const body = lms.slice(lms.indexOf("async listAllLiveSessions"), lms.indexOf("tx.lmsLiveSession.findMany", lms.indexOf("async listAllLiveSessions")));
    expect(body).toMatch(/if \(classIds && opts\.classId && !classIds\.includes\(opts\.classId\)\)/);
    expect(body).not.toMatch(/\.\.\.\(opts\.classId \? \{ classId: opts\.classId \} : \{\}\)/);
  });

  it("F39: a teacher's reach to accommodation records is ACTIVE enrolment only", () => {
    const ex = src("integrity/exemption.service.ts");
    expect(ex.match(/status: "ACTIVE", classId: \{ in:/g) ?? []).toHaveLength(2);
  });
});
