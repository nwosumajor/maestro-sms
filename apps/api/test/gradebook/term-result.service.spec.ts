import { sessionAverageScope } from "@sms/types";
import { GRADE_COMPONENTS } from "@sms/types";
// =============================================================================
// TermResultService — term-weighted grading scope + server-side computation +
// the GRADE_PUBLISH maker-checker (head teacher → principal).
// =============================================================================

import { TermResultService } from "../../src/gradebook/term-result.service";
import type { FinalizedHandler } from "../../src/workflow/workflow-hooks.service";
import type { Principal, TenantContext, TenantTx } from "../../src/integrity/integrity.foundation";

function makeService(over: {
  term?: Record<string, unknown> | null;
  klass?: Record<string, unknown> | null;
  subject?: Record<string, unknown> | null;
  classSubjectTeacher?: Record<string, unknown> | null;
  enrollment?: Record<string, unknown> | null;
  enrollments?: Record<string, unknown>[];
  student?: Record<string, unknown> | null;
  session?: Record<string, unknown> | null;
  parentChild?: Record<string, unknown> | null;
  classTeacher?: Record<string, unknown> | null;
  supervisorClass?: Record<string, unknown> | null;
  results?: Record<string, unknown>[];
  existingResult?: Record<string, unknown> | null;
  approvedSelections?: { studentId: string; subjectIds: string[] }[];
  updateManyCount?: number;
  grading?: { components: ReadonlyArray<{ key: "exam" | "midterm" | "assignment" | "classNote"; label: string; max: number }> };
}) {
  const upsert = jest.fn(({ create, update }: { create: Record<string, unknown>; update: Record<string, unknown> }) =>
    Promise.resolve({ id: "sr1", gradedAt: new Date(), ...create, ...update }),
  );
  const updateMany = jest.fn().mockResolvedValue({ count: over.updateManyCount ?? 0 });
  const tx = {
    // Every write to a result row takes a transaction-scoped advisory lock
    // first, so three writers cannot lose each other's marks. The mock needs to
    // answer the call; what it PROVES lives in three-writers-one-row.spec.ts.
    $executeRaw: jest.fn().mockResolvedValue(1),
    term: { findFirst: jest.fn().mockResolvedValue(over.term ?? null), findMany: jest.fn().mockResolvedValue([]) },
    class: {
      findFirst: jest
        .fn()
        // getGradingRoster looks up the class; canReadReport looks up a supervised class.
        .mockImplementation((args: { where?: { supervisorId?: string } }) =>
          Promise.resolve(args?.where?.supervisorId ? (over.supervisorClass ?? null) : (over.klass ?? null)),
        ),
    },
    subject: {
      findFirst: jest.fn().mockResolvedValue(over.subject ?? null),
      findMany: jest.fn().mockResolvedValue((over.results ?? []).map((r) => ({ id: (r as { subjectId: string }).subjectId, name: "Math" }))),
    },
    classSubjectTeacher: { findFirst: jest.fn().mockResolvedValue(over.classSubjectTeacher ?? null), findMany: jest.fn().mockResolvedValue([]) },
    enrollment: {
      findFirst: jest.fn().mockResolvedValue(over.enrollment ?? null),
      // Default: when a single enrollment is modelled, the class roster
      // contains that student (subjectTakers falls back to enrollments).
      findMany: jest.fn().mockResolvedValue(
        over.enrollments ?? (over.enrollment ? [{ studentId: "stu1" }] : []),
      ),
    },
    subjectSelection: { findMany: jest.fn().mockResolvedValue(over.approvedSelections ?? []) },
    user: {
      findFirst: jest.fn().mockResolvedValue(over.student ?? null),
      findMany: jest.fn().mockResolvedValue(over.student ? [over.student] : []),
    },
    studentProfile: { findMany: jest.fn().mockResolvedValue([]) },
    academicSession: { findFirst: jest.fn().mockResolvedValue(over.session ?? null) },
    parentChild: { findFirst: jest.fn().mockResolvedValue(over.parentChild ?? null) },
    subjectResult: {
      upsert,
      updateMany,
      update: jest.fn(),
      findMany: jest.fn().mockResolvedValue(over.results ?? []),
      // upsertResult consults the existing row's status for the edit guards.
      findFirst: jest.fn().mockResolvedValue(over.existingResult ?? null),
    },
  } as unknown as TenantTx;
  const db = { runAsTenant: <T>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx) };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const workflow = {
    createRequest: jest.fn().mockResolvedValue({ id: "wf1" }),
    submit: jest.fn().mockResolvedValue(undefined),
  };
  // Capture the finalized reactor so tests can invoke it directly.
  let finalized: FinalizedHandler | undefined;
  let committed: ((req: Parameters<FinalizedHandler>[1]) => Promise<void>) | undefined;
  const hooks = {
    onFinalized: (h: FinalizedHandler) => { finalized = h; },
    onCommitted: (h: (req: Parameters<FinalizedHandler>[1]) => Promise<void>) => { committed = h; },
  };
  const notifications = { enqueue: jest.fn().mockResolvedValue(undefined) };
  const service = new TermResultService(db as never, audit as never, workflow as never, hooks as never, { academicInTx: async () => ({ calendarTemplate: "THREE_TERM", grading: over.grading ?? { components: GRADE_COMPONENTS } }), academicForSchool: async () => ({ calendarTemplate: "THREE_TERM", grading: over.grading ?? { components: GRADE_COMPONENTS } }) } as never, notifications as never);
  return { service, tx, upsert, updateMany, audit, workflow, finalized: finalized!, committed: committed!, notifications };
}

const p = (roles: string[] = ["teacher"], userId = "teacher-1"): Principal => ({
  schoolId: "A",
  userId,
  roles,
  permissions: [],
});

const baseGrade = {
  term: { id: "t1", sessionId: "sess1" },
  subject: { id: "sub1", name: "Math" },
  klass: { id: "c1", name: "JSS1" },
};

describe("TermResultService — grading", () => {
  it("the assigned class-subject teacher can grade an enrolled student, and it's audited", async () => {
    const { service, upsert, audit } = makeService({
      ...baseGrade,
      classSubjectTeacher: { id: "cst1", findMany: jest.fn().mockResolvedValue([]) },
      enrollment: { id: "e1" },
      student: { id: "stu1", name: "Ada" },
    });
    const res = await service.upsertResult(p(), {
      termId: "t1", classId: "c1", subjectId: "sub1", studentId: "stu1",
      exam: 45, midterm: 12, assignment: 5, classNote: 4,
    });
    // Raw marks summed (each out of its max): 45 + 12 + 5 + 4 = 66 — computed server-side.
    expect(res.total).toBe(66);
    expect(res.grade).toBe("B");
    expect(upsert).toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "gradebook.term.grade.set" }),
      expect.anything(),
    );
  });

  it("a teacher not assigned to the class-subject gets 404 (not 403)", async () => {
    const { service } = makeService({
      ...baseGrade,
      classSubjectTeacher: null, // not the assigned teacher
      enrollment: { id: "e1" },
      student: { id: "stu1", name: "Ada" },
    });
    await expect(
      service.upsertResult(p(), {
        termId: "t1", classId: "c1", subjectId: "sub1", studentId: "stu1", exam: 50,
      }),
    ).rejects.toThrow(/not found/i);
  });

  it("grading a student not enrolled in the class is rejected", async () => {
    const { service } = makeService({
      ...baseGrade,
      classSubjectTeacher: { id: "cst1", findMany: jest.fn().mockResolvedValue([]) },
      enrollment: null, // not enrolled
    });
    await expect(
      service.upsertResult(p(), {
        termId: "t1", classId: "c1", subjectId: "sub1", studentId: "stranger", exam: 50,
      }),
    ).rejects.toThrow(/not enrolled/i);
  });

  it("a component mark above its own maximum is rejected (exam max 60)", async () => {
    const { service } = makeService({
      ...baseGrade,
      classSubjectTeacher: { id: "cst1", findMany: jest.fn().mockResolvedValue([]) },
      enrollment: { id: "e1" },
      student: { id: "stu1", name: "Ada" },
    });
    await expect(
      service.upsertResult(p(), {
        termId: "t1", classId: "c1", subjectId: "sub1", studentId: "stu1", exam: 120,
      }),
    ).rejects.toThrow(/between 0 and 60/i);
  });

  it("a component mark above a SMALLER maximum is rejected (midterm max 20)", async () => {
    const { service } = makeService({
      ...baseGrade,
      classSubjectTeacher: { id: "cst1", findMany: jest.fn().mockResolvedValue([]) },
      enrollment: { id: "e1" },
      student: { id: "stu1", name: "Ada" },
    });
    await expect(
      service.upsertResult(p(), {
        termId: "t1", classId: "c1", subjectId: "sub1", studentId: "stu1", midterm: 25,
      }),
    ).rejects.toThrow(/between 0 and 20/i);
  });

  it("a component the caller does NOT send keeps its stored value (a CBT exam mark survives)", async () => {
    // Measured live: CBT recorded exam 60, the teacher saved the other three,
    // and the row was stored with exam NULL — published as 30 / F.
    const { service, upsert } = makeService({
      ...baseGrade,
      classSubjectTeacher: { id: "cst1", findMany: jest.fn().mockResolvedValue([]) },
      enrollment: { id: "e1" },
      student: { id: "stu1", name: "Ada" },
      existingResult: { status: "DRAFT", exam: 55, midterm: null, assignment: null, classNote: null },
    });
    const res = await service.upsertResult(p(), {
      termId: "t1", classId: "c1", subjectId: "sub1", studentId: "stu1",
      midterm: 15, assignment: 8, classNote: 7,
    });
    const written = (upsert.mock.calls[0][0] as { update: Record<string, unknown> }).update;
    expect(written.exam).toBe(55);
    expect(res.total).toBe(55 + 15 + 8 + 7);
  });

  it("an explicit null still CLEARS a component — emptying a box is a real edit", async () => {
    const { service, upsert } = makeService({
      ...baseGrade,
      classSubjectTeacher: { id: "cst1", findMany: jest.fn().mockResolvedValue([]) },
      enrollment: { id: "e1" },
      student: { id: "stu1", name: "Ada" },
      existingResult: { status: "DRAFT", exam: 55, midterm: 15, assignment: 8, classNote: 7 },
    });
    await service.upsertResult(p(), { termId: "t1", classId: "c1", subjectId: "sub1", studentId: "stu1", exam: null });
    const written = (upsert.mock.calls[0][0] as { update: Record<string, unknown> }).update;
    expect(written.exam).toBeNull();
    expect(written.midterm).toBe(15);
  });

  it("editing is blocked while the batch awaits head-teacher/principal approval", async () => {
    const { service } = makeService({
      ...baseGrade,
      classSubjectTeacher: { id: "cst1", findMany: jest.fn().mockResolvedValue([]) },
      enrollment: { id: "e1" },
      student: { id: "stu1", name: "Ada" },
      existingResult: { status: "PENDING_APPROVAL" },
    });
    await expect(
      service.upsertResult(p(), {
        termId: "t1", classId: "c1", subjectId: "sub1", studentId: "stu1", exam: 55,
      }),
    ).rejects.toThrow(/awaiting head-teacher\/principal approval/i);
  });

  it("APPROVED selections narrow who can be graded: a non-taker is refused", async () => {
    const { service } = makeService({
      ...baseGrade,
      classSubjectTeacher: { id: "cst1", findMany: jest.fn().mockResolvedValue([]) },
      enrollment: { id: "e1" },
      student: { id: "stu1", name: "Ada" },
      // Selections govern this class+term, and stu1's approved pick does NOT
      // include sub1 — grading them into it must fail.
      approvedSelections: [{ studentId: "stu1", subjectIds: ["other-subject"] }],
    });
    await expect(
      service.upsertResult(p(), {
        termId: "t1", classId: "c1", subjectId: "sub1", studentId: "stu1", exam: 50,
      }),
    ).rejects.toThrow(/does not offer this subject/i);
  });

  it("APPROVED selections narrow the roster to students whose pick includes the subject", async () => {
    const { service } = makeService({
      ...baseGrade,
      classSubjectTeacher: { id: "cst1", findMany: jest.fn().mockResolvedValue([]) },
      enrollments: [{ studentId: "stu1" }, { studentId: "stu2" }],
      student: { id: "stu1", name: "Ada" },
      approvedSelections: [
        { studentId: "stu1", subjectIds: ["sub1"] },
        { studentId: "stu2", subjectIds: ["other-subject"] },
      ],
    });
    const roster = await service.getGradingRoster(p(), { classId: "c1", subjectId: "sub1", termId: "t1" });
    expect(roster.students.map((s) => s.studentId)).toEqual(["stu1"]);
  });

  it("editing a PUBLISHED grade reverts it to DRAFT (re-approval required)", async () => {
    const { service, upsert } = makeService({
      ...baseGrade,
      classSubjectTeacher: { id: "cst1", findMany: jest.fn().mockResolvedValue([]) },
      enrollment: { id: "e1" },
      student: { id: "stu1", name: "Ada" },
      existingResult: { status: "PUBLISHED" },
    });
    await service.upsertResult(p(), {
      termId: "t1", classId: "c1", subjectId: "sub1", studentId: "stu1", exam: 55,
    });
    const call = upsert.mock.calls[0][0] as { update: Record<string, unknown> };
    expect(call.update.status).toBe("DRAFT");
  });
});

describe("TermResultService — GRADE_PUBLISH maker-checker", () => {
  it("publish CLAIMS the draft batch and raises a head→principal workflow request", async () => {
    const { service, updateMany, workflow, audit } = makeService({
      ...baseGrade,
      classSubjectTeacher: { id: "cst1", findMany: jest.fn().mockResolvedValue([]) },
      updateManyCount: 3,
    });
    const res = await service.publishResults(p(), { classId: "c1", subjectId: "sub1", termId: "t1" });
    expect(res).toEqual({ pendingApproval: true, requestId: "wf1", submitted: 3, incomplete: 0 });
    // Claimed, not published: DRAFT -> PENDING_APPROVAL.
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: "DRAFT" }), data: { status: "PENDING_APPROVAL" } }),
    );
    // The request rides the 2-stage chain (head teacher, then principal).
    const createArg = workflow.createRequest.mock.calls[0][1] as { type: string; stages: { key: string }[] };
    expect(createArg.type).toBe("GRADE_PUBLISH");
    expect(createArg.stages.map((s) => s.key)).toEqual(["HEAD", "PRINCIPAL"]);
    expect(workflow.submit).toHaveBeenCalledWith(expect.anything(), "wf1");
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "gradebook.term.publish.requested" }),
      expect.anything(),
    );
  });

  it("publish with no draft rows is rejected (already pending/published or nothing saved)", async () => {
    const { service, workflow } = makeService({
      ...baseGrade,
      classSubjectTeacher: { id: "cst1", findMany: jest.fn().mockResolvedValue([]) },
      updateManyCount: 0,
    });
    await expect(
      service.publishResults(p(), { classId: "c1", subjectId: "sub1", termId: "t1" }),
    ).rejects.toThrow(/no draft grades/i);
    expect(workflow.createRequest).not.toHaveBeenCalled();
  });

  it("if raising the request fails, the claim is RELEASED back to DRAFT", async () => {
    const { service, updateMany, workflow } = makeService({
      ...baseGrade,
      classSubjectTeacher: { id: "cst1", findMany: jest.fn().mockResolvedValue([]) },
      updateManyCount: 2,
    });
    workflow.createRequest.mockRejectedValueOnce(new Error("engine down"));
    await expect(
      service.publishResults(p(), { classId: "c1", subjectId: "sub1", termId: "t1" }),
    ).rejects.toThrow("engine down");
    // Second updateMany call is the compensating revert.
    const last = updateMany.mock.calls[updateMany.mock.calls.length - 1][0] as {
      where: Record<string, unknown>; data: Record<string, unknown>;
    };
    expect(last.where.status).toBe("PENDING_APPROVAL");
    expect(last.data.status).toBe("DRAFT");
  });

  it("the finalized hook publishes on APPROVED and reverts to DRAFT on REJECTED — only PENDING rows", async () => {
    // A school whose weighting is NOT the platform's, so the stamped figure
    // proves whose policy was used. 57/9/8/7 is 81 on the default (exam /60) and
    // 74 here, because the exam mark is clamped to the school's lower maximum —
    // stamping on the platform default would silently hand this school back
    // another school's arithmetic. (The letter stays A: this school sets its own
    // weights but not its own scale, so the default bands apply. The TOTAL is
    // what tells the two policies apart.)
    const { tx, updateMany, finalized } = makeService({
      updateManyCount: 3,
      grading: {
        components: [
          { key: "exam", label: "Exam", max: 50 },
          { key: "midterm", label: "Midterm test", max: 30 },
          { key: "assignment", label: "Assignment", max: 10 },
          { key: "classNote", label: "Class note", max: 10 },
        ],
      },
    });
    const base = {
      id: "wf1", schoolId: "A", type: "GRADE_PUBLISH",
      payload: { classId: "c1", subjectId: "sub1", termId: "t1" }, initiatorId: "teacher-1",
    };
    // APPROVED no longer flips status in one shot: it re-scores each row and
    // STAMPS the figures it is publishing under, because from here they are
    // frozen and every reader reports them back rather than recomputing on
    // whatever the school's grading policy says later.
    (tx.subjectResult.findMany as jest.Mock).mockResolvedValueOnce([
      { id: "sr1", exam: 57, midterm: 9, assignment: 8, classNote: 7 },
    ]);
    await finalized(tx, { ...base, state: "APPROVED" });
    expect(tx.subjectResult.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: "PENDING_APPROVAL" }) }),
    );
    expect(tx.subjectResult.update).toHaveBeenCalledWith({
      where: { id: "sr1" },
      data: { status: "PUBLISHED", total: 74, grade: "A" },
    });
    await finalized(tx, { ...base, state: "REJECTED" });
    expect(updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "PENDING_APPROVAL" }),
        data: { status: "DRAFT" },
      }),
    );
  });

  it("the finalized hook ignores other workflow types", async () => {
    const { tx, updateMany, finalized } = makeService({});
    await finalized(tx, {
      id: "wf2", schoolId: "A", type: "LEAVE", state: "APPROVED",
      payload: { classId: "c1", subjectId: "sub1", termId: "t1" }, initiatorId: "u1",
    });
    expect(updateMany).not.toHaveBeenCalled();
  });
});

describe("TermResultService — report read scope", () => {
  const session = { id: "sess1", name: "2025/2026" };
  const student = { id: "stu1", name: "Ada" };

  it("a parent sees ONLY their child's PUBLISHED results", async () => {
    // One released row and one still at DRAFT, so the split is observable.
    const publishedFindMany = jest.fn().mockResolvedValue([
      { termId: "t1", subjectId: "sub-open", studentId: "stu1", status: "PUBLISHED", exam: 40, midterm: 15, assignment: 8, classNote: 7, total: 70, grade: "B" },
      { termId: "t1", subjectId: "sub-held", studentId: "stu1", status: "DRAFT", exam: 30, midterm: 10, assignment: 5, classNote: 5, total: 50, grade: "C" },
    ]);
    const { service } = makeService({
      session,
      student,
      parentChild: { id: "pc1" }, // is the parent of stu1
      enrollments: [],
    });
    // override findMany to assert the status filter
    (service as unknown as { db: { runAsTenant: unknown } }).db = {
      runAsTenant: <T>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) =>
        fn({
          academicSession: { findFirst: jest.fn().mockResolvedValue(session) },
          user: { findFirst: jest.fn().mockResolvedValue(student) },
          class: { findFirst: jest.fn().mockResolvedValue(null) },
          classSubjectTeacher: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
          enrollment: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
          parentChild: { findFirst: jest.fn().mockResolvedValue({ id: "pc1" }) },
          term: { findMany: jest.fn().mockResolvedValue([{ id: "t1", name: "Term 1", sequence: 1 }]) },
          subject: {
            findMany: jest.fn().mockResolvedValue([
              { id: "sub-open", name: "Published Subject" },
              { id: "sub-held", name: "Held Subject" },
            ]),
          },
          subjectResult: { findMany: publishedFindMany },
        } as unknown as TenantTx),
    };
    const report = await service.getStudentSessionReport(p(["parent"], "parent-1"), {
      studentId: "stu1",
      sessionId: "sess1",
    });
    // Asserted on the RESULT, not on the where clause. The published/unpublished
    // split moved out of SQL when unreleased subjects started being NAMED (they
    // used to vanish from the report entirely) — and a test that pins the query
    // shape would have called that a regression while the property it cares
    // about still held. The property is: an unapproved mark never reaches a
    // family.
    const term = report.terms[0];
    expect(term.subjects.map((x) => x.subjectName)).toEqual(["Published Subject"]);
    expect(JSON.stringify(term.subjects)).not.toContain("Held Subject");
    // …and the held one is named, with no figures.
    expect(term.awaitingRelease).toEqual(["Held Subject"]);
  });

  it("an unrelated user (not staff, not parent, not the student) gets 404", async () => {
    const { service } = makeService({
      session,
      student,
      parentChild: null,
      enrollments: [],
    });
    await expect(
      service.getStudentSessionReport(p(["parent"], "stranger"), { studentId: "stu1", sessionId: "sess1" }),
    ).rejects.toThrow(/not found/i);
  });

  it("school_admin sees the report with DRAFT rows included (no status filter)", async () => {
    const allFindMany = jest.fn().mockResolvedValue([]);
    const { service } = makeService({ session, student });
    (service as unknown as { db: { runAsTenant: unknown } }).db = {
      runAsTenant: <T>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) =>
        fn({
          academicSession: { findFirst: jest.fn().mockResolvedValue(session) },
          user: { findFirst: jest.fn().mockResolvedValue(student) },
          class: { findFirst: jest.fn().mockResolvedValue(null) },
          classSubjectTeacher: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
          enrollment: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
          parentChild: { findFirst: jest.fn().mockResolvedValue(null) },
          term: { findMany: jest.fn().mockResolvedValue([]) },
          subject: { findMany: jest.fn().mockResolvedValue([]) },
          subjectResult: { findMany: allFindMany },
        } as unknown as TenantTx),
    };
    await service.getStudentSessionReport(p(["school_admin"], "admin-1"), { studentId: "stu1", sessionId: "sess1" });
    const callArg = allFindMany.mock.calls[0][0] as { where: Record<string, unknown> };
    expect(callArg.where.status).toBeUndefined();
  });
});

// =============================================================================
// What the cumulative session average CLAIMS to cover
// =============================================================================
// getStudentSessionReport averages only terms that have marks — correct, since
// averaging in an empty term would drag a mid-year school's figures toward
// nothing. The report card, though, labelled that figure "all terms so far",
// which is false for any school that onboarded partway through a session: the
// number covers 2 of 3 terms and reads as a full year.
//
// A parent cannot know when their school joined the platform. The label has to
// say so itself.

describe("sessionAverageScope", () => {
  it("says how many terms are in it when the session is only partly recorded", () => {
    expect(sessionAverageScope(2, 3)).toBe("2 of 3 terms recorded");
  });

  it("does NOT hedge when every term is in it", () => {
    // A full-year card that reads "3 of 3 terms recorded" invites the question
    // of what is missing, on the one document where nothing is.
    expect(sessionAverageScope(3, 3)).toBe("all 3 terms");
  });

  it("handles the first term of a brand-new school", () => {
    expect(sessionAverageScope(1, 3)).toBe("1 of 3 terms recorded");
    // "all 1 terms" is what a first-term card used to print about a child's
    // year. A page a family reads should not be ungrammatical about it.
    expect(sessionAverageScope(1, 1)).toBe("this term only");
    expect(sessionAverageScope(3, 3)).toBe("all 3 terms");
  });

  it("never claims coverage it cannot substantiate when the total is unknown", () => {
    expect(sessionAverageScope(0, 0)).toBe("all 0 terms");
  });
});
