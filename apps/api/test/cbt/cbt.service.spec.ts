// =============================================================================
// CbtService — teacher subject/class scoping, the CBT_EXAM_PUBLISH and
// CBT_ANSWER_RELEASE maker-checkers, and the answer-key release gate on the
// student sitting view.
// =============================================================================

import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { CbtService } from "../../src/cbt/cbt.service";
import type { FinalizedHandler } from "../../src/workflow/workflow-hooks.service";
import type { Principal, TenantContext, TenantTx } from "../../src/integrity/integrity.foundation";

function makeService(over: {
  bank?: Record<string, unknown> | null;
  banks?: Record<string, unknown>[];
  taught?: { subjectId: string; classId?: string }[];
  teachesLookup?: boolean;
  subject?: Record<string, unknown> | null;
  klass?: Record<string, unknown> | null;
  exam?: Record<string, unknown> | null;
  examUpdateCount?: number;
  questionCount?: number;
  sitting?: Record<string, unknown> | null;
  questions?: Record<string, unknown>[];
  workflowFails?: boolean;
}) {
  const examUpdateMany = jest.fn().mockResolvedValue({ count: over.examUpdateCount ?? 1 });
  const bankCreate = jest.fn(({ data }: { data: Record<string, unknown> }) =>
    Promise.resolve({ id: "bank-new", createdAt: new Date(), ...data }),
  );
  const tx = {
    // Theory answers are their own rows now; an objective-only paper has none.
    // createExam stamps the paper's term at creation.
    term: { findFirst: jest.fn().mockResolvedValue({ id: "term1", sessionId: "sess1" }) },
    cbtTheoryAnswer: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null), upsert: jest.fn(), update: jest.fn() },
    cbtQuestionBank: {
      findFirst: jest.fn().mockResolvedValue(over.bank ?? null),
      findMany: jest.fn().mockResolvedValue(over.banks ?? []),
      create: bankCreate,
    },
    // getBankQuestions asks the database, in ONE query, which questions a
    // candidate has already sat and whether an exam window is open — that is what
    // decides which of them the screen offers to edit or delete.
    $queryRaw: jest.fn().mockResolvedValue([]),
    cbtQuestion: {
      count: jest.fn().mockResolvedValue(over.questionCount ?? 5),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      groupBy: jest.fn().mockResolvedValue([]),
      findMany: jest.fn().mockResolvedValue(over.questions ?? []),
    },
    cbtExam: {
      findFirst: jest.fn().mockResolvedValue(over.exam ?? null),
      updateMany: examUpdateMany,
      create: jest.fn(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: "exam-new", status: "DRAFT", answerRelease: "HIDDEN", answersReleasedAt: null, ...data }),
      ),
    },
    cbtSitting: {
      findFirst: jest.fn().mockResolvedValue(over.sitting ?? null),
      // Closing finalizes open sittings, and release counts the ones still in
      // (finding F78) — none in these fixtures.
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    classSubjectTeacher: {
      findMany: jest.fn().mockResolvedValue((over.taught ?? []).map((t) => ({ subjectId: t.subjectId }))),
      findFirst: jest.fn().mockResolvedValue(over.teachesLookup ? { id: "cst1" } : null),
    },
    subject: {
      findFirst: jest.fn().mockResolvedValue(over.subject ?? null),
      findMany: jest.fn().mockResolvedValue([]),
    },
    class: {
      findFirst: jest.fn().mockResolvedValue(over.klass ?? null),
      findMany: jest.fn().mockResolvedValue([]),
    },
    enrollment: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
    scholarshipApplication: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
    user: { findMany: jest.fn().mockResolvedValue([]) },
  } as unknown as TenantTx;
  const db = { runAsTenant: <T>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx) };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const workflow = over.workflowFails
    ? {
        createRequest: jest.fn().mockRejectedValue(new Error("workflow down")),
        submit: jest.fn(),
      }
    : {
        createRequest: jest.fn().mockResolvedValue({ id: "wf1" }),
        submit: jest.fn().mockResolvedValue(undefined),
      };
  let finalized: FinalizedHandler | undefined;
  const hooks = { onFinalized: (h: FinalizedHandler) => { finalized = h; } };
  // CBT pushes scores into the gradebook; the push itself is tested there.
  const notifications = { enqueue: jest.fn().mockResolvedValue(undefined) };
  const termResults = { applyExamComponent: jest.fn().mockResolvedValue({}) };
  const service = new CbtService(db as never, audit as never, workflow as never, termResults as never, notifications as never, REGION_STUB,
    // Integrity signals from the exam hall are NDPR-consent-gated now, the same
    // as the assessment path that writes the identical rows. Consent granted
    // here, so these cases exercise the recording itself; the refusal has its
    // own suite.
    { hasIntegrityConsent: async () => true } as never, hooks as never);
  return { service, tx, audit, workflow, examUpdateMany, bankCreate, finalized: finalized! };
}

const teacher = (userId = "t1"): Principal => ({ schoolId: "A", userId, roles: ["teacher"], permissions: [] });
const admin = (userId = "adm1"): Principal => ({ schoolId: "A", userId, roles: ["school_admin"], permissions: [] });

import { GRADE_COMPONENTS } from "@sms/types";

const REGION_STUB = {
  academicInTx: async () => ({ calendarTemplate: "THREE_TERM", grading: { components: GRADE_COMPONENTS } }),
  academicForSchool: async () => ({ calendarTemplate: "THREE_TERM", grading: { components: GRADE_COMPONENTS } }),
} as never;

describe("CbtService — teacher subject scoping", () => {
  it("a teacher must pick a subject for a new bank", async () => {
    const { service } = makeService({});
    await expect(service.createBank(teacher(), { name: "Fractions" })).rejects.toBeInstanceOf(BadRequestException);
  });

  it("a teacher cannot create a bank for a subject they don't teach (404, not 403)", async () => {
    const { service } = makeService({ teachesLookup: false, subject: { name: "Chemistry" } });
    await expect(
      service.createBank(teacher(), { name: "Organic", subjectId: "sub-chem" }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it("a teacher creates a bank for a taught subject; the subject label is resolved and it's audited", async () => {
    const { service, audit } = makeService({ teachesLookup: true, subject: { name: "Mathematics" } });
    const bank = await service.createBank(teacher(), { name: "Fractions", subjectId: "sub-math" });
    expect(bank.subject).toBe("Mathematics");
    expect(bank.subjectId).toBe("sub-math");
    expect(audit.record).toHaveBeenCalled();
  });

  it("EVERY bank must name a subject — even one created by school-wide staff", async () => {
    // A subject-less bank is invisible and un-fillable to every teacher (access
    // is decided by subject), so it would silently become admin-only. Refusing it
    // at creation is what keeps question authoring delegable to subject teachers.
    const { service } = makeService({});
    await expect(service.createBank(admin(), { name: "General knowledge" })).rejects.toBeInstanceOf(BadRequestException);
  });

  // --- listBanks must be REACHABLE by both audiences --------------------------

  it("a head teacher (cbt.review) LISTS every bank in the school", async () => {
    // Without this a head teacher could never discover a bank to review: the list
    // used to require cbt.manage, and non-school-wide callers were scoped to
    // subjects they teach — a head teacher teaches none, so it returned nothing.
    const { service, tx } = makeService({
      banks: [
        { id: "b1", name: "Maths", subject: "Maths", subjectId: "sub-math", createdById: "t1", createdAt: new Date() },
        { id: "b2", name: "Chem", subject: "Chem", subjectId: "sub-chem", createdById: "t2", createdAt: new Date() },
      ],
      taught: [],
    });
    const head: Principal = { schoolId: "A", userId: "head1", roles: ["head_teacher"], permissions: ["cbt.review"] };
    const list = await service.listBanks(head);
    expect(list.map((b) => b.id)).toEqual(["b1", "b2"]);
    // School-wide read means NO SUBJECT and NO AUTHOR filter was applied.
    // ANCHORED ON THE PROPERTY, not on an empty object: this asserted
    // `where: {}` and went red when platform-materialised scholarship banks
    // were excluded — a fixed-text assertion firing on a change that
    // STRENGTHENS what it guards, which this repo records repeatedly.
    const where = (tx.cbtQuestionBank.findMany as jest.Mock).mock.calls[0][0].where;
    expect(where.OR).toBeUndefined();
    expect(where.subjectId).toBeUndefined();
    expect(where.createdById).toBeUndefined();
    // and a platform paper is still not one of the school's banks
    expect(where.scholarshipProgramId).toBeNull();
  });

  it("listBanks 404s for someone holding neither cbt.manage nor cbt.review", async () => {
    const { service } = makeService({ banks: [] });
    const student: Principal = { schoolId: "A", userId: "s1", roles: ["student"], permissions: ["cbt.take"] };
    await expect(service.listBanks(student)).rejects.toBeInstanceOf(NotFoundException);
  });

  it("a teacher's bank list stays scoped to subjects they teach", async () => {
    const { service, tx } = makeService({ banks: [], taught: [{ subjectId: "sub-math" }] });
    await service.listBanks({ ...teacher(), permissions: ["cbt.manage"] });
    // A subject filter IS applied for a plain teacher (not school-wide).
    expect(tx.cbtQuestionBank.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ OR: expect.anything() }) }),
    );
  });

  // --- reading questions back: editors see the key, reviewers do not ----------

  it("a subject teacher READS their own bank's questions WITH the answer key", async () => {
    const { service } = makeService({
      bank: { id: "b1", name: "Maths bank", subject: "Maths", createdById: "t1", subjectId: "sub-math" },
      taught: [{ subjectId: "sub-math" }],
      questions: [{ id: "q1", prompt: "2+2?", choices: ["3", "4"], answerIndex: 1 }],
    });
    const view = await service.getBankQuestions(
      { ...teacher(), permissions: ["cbt.manage"] },
      "b1",
    );
    expect(view.canEdit).toBe(true);
    expect(view.questions[0].answerIndex).toBe(1); // author may proofread the key
  });

  it("a head teacher (cbt.review) READS questions but NEVER the answer key", async () => {
    const { service } = makeService({
      bank: { id: "b1", name: "Maths bank", subject: "Maths", createdById: "someone-else", subjectId: "sub-math" },
      taught: [],
      questions: [{ id: "q1", prompt: "2+2?", choices: ["3", "4"], answerIndex: 1 }],
    });
    const head: Principal = { schoolId: "A", userId: "head1", roles: ["head_teacher"], permissions: ["cbt.review"] };
    const view = await service.getBankQuestions(head, "b1");
    expect(view.canEdit).toBe(false);
    expect(view.questions[0].prompt).toBe("2+2?");
    expect(view.questions[0].choices).toEqual(["3", "4"]);
    expect(view.questions[0].answerIndex).toBeNull(); // SECURITY: key withheld
  });

  it("a teacher CANNOT read another subject's bank at all (404, not 403)", async () => {
    const { service } = makeService({
      bank: { id: "b1", name: "Chem bank", subject: "Chem", createdById: "someone-else", subjectId: "sub-chem" },
      taught: [{ subjectId: "sub-math" }],
    });
    await expect(
      service.getBankQuestions({ ...teacher(), permissions: ["cbt.manage"] }, "b1"),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it("someone with neither permission gets 404 (no existence disclosure)", async () => {
    const { service } = makeService({
      bank: { id: "b1", name: "Maths bank", subject: "Maths", createdById: "x", subjectId: "sub-math" },
      taught: [],
    });
    const student: Principal = { schoolId: "A", userId: "s1", roles: ["student"], permissions: ["cbt.take"] };
    await expect(service.getBankQuestions(student, "b1")).rejects.toBeInstanceOf(NotFoundException);
  });

  it("a teacher cannot add questions to a bank outside their subjects (404, not 403)", async () => {
    const { service } = makeService({
      bank: { id: "b1", createdById: "someone-else", subjectId: "sub-chem" },
      taught: [{ subjectId: "sub-math" }],
    });
    await expect(
      service.addQuestions(teacher(), "b1", [{ prompt: "Q", choices: ["a", "b"], answerIndex: 0 }]),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it("a teacher may add questions to a bank for a subject they teach", async () => {
    const { service, tx } = makeService({
      bank: { id: "b1", createdById: "someone-else", subjectId: "sub-math" },
      taught: [{ subjectId: "sub-math" }],
    });
    const res = await service.addQuestions(teacher(), "b1", [{ prompt: "Q", choices: ["a", "b"], answerIndex: 0 }]);
    expect(res.added).toBe(1);
    expect((tx as unknown as { cbtQuestion: { createMany: jest.Mock } }).cbtQuestion.createMany).toHaveBeenCalled();
  });

  it("a teacher's exam must name one of their classes", async () => {
    const { service } = makeService({ bank: { id: "b1", createdById: "t1", subjectId: "sub-math" } });
    await expect(
      service.createExam(teacher(), {
        bankId: "b1",
        title: "Test",
        questionCount: 5,
        durationMinutes: 30,
        startAt: new Date().toISOString(),
        endAt: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("a teacher cannot aim an exam at a class where they don't teach the bank's subject (404)", async () => {
    const { service } = makeService({
      bank: { id: "b1", createdById: "t1", subjectId: "sub-math" },
      teachesLookup: false,
    });
    await expect(
      service.createExam(teacher(), {
        bankId: "b1",
        title: "Test",
        classId: "c-other",
        questionCount: 5,
        durationMinutes: 30,
        startAt: new Date().toISOString(),
        endAt: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe("CbtService — exam publish maker-checker", () => {
  const draftExam = { id: "e1", title: "Mock", bankId: "b1", createdById: "t1", status: "DRAFT" };

  it("requestPublish claims the draft and raises a CBT_EXAM_PUBLISH request", async () => {
    const { service, workflow, examUpdateMany } = makeService({ exam: draftExam });
    const res = await service.requestPublish(teacher("t1"), "e1");
    expect(res).toEqual({ pendingApproval: true, requestId: "wf1" });
    expect(examUpdateMany).toHaveBeenCalledWith({
      where: { id: "e1", status: "DRAFT" },
      data: { status: "PENDING_APPROVAL" },
    });
    expect(workflow.createRequest).toHaveBeenCalledWith(
      expect.anything(),
      // The approver's one-line summary rides beside the id.
      expect.objectContaining({ type: "CBT_EXAM_PUBLISH", payload: expect.objectContaining({ examId: "e1", summary: expect.any(String) }) }),
    );
    expect(workflow.submit).toHaveBeenCalledWith(expect.anything(), "wf1");
  });

  it("another teacher cannot request publish of an exam they didn't create (404)", async () => {
    const { service } = makeService({ exam: draftExam });
    await expect(service.requestPublish(teacher("t2"), "e1")).rejects.toBeInstanceOf(NotFoundException);
  });

  it("a non-draft exam can't be re-submitted (idempotency guard)", async () => {
    const { service } = makeService({ exam: { ...draftExam, status: "PENDING_APPROVAL" }, examUpdateCount: 0 });
    await expect(service.requestPublish(teacher("t1"), "e1")).rejects.toBeInstanceOf(ConflictException);
  });

  it("releases the claim (back to DRAFT) when raising the workflow request fails", async () => {
    const { service, examUpdateMany } = makeService({ exam: draftExam, workflowFails: true });
    await expect(service.requestPublish(teacher("t1"), "e1")).rejects.toThrow("workflow down");
    expect(examUpdateMany).toHaveBeenLastCalledWith({
      where: { id: "e1", status: "PENDING_APPROVAL" },
      data: { status: "DRAFT" },
    });
  });

  it("the finalized reactor publishes on APPROVED and reverts to DRAFT on REJECTED", async () => {
    const { tx, examUpdateMany, finalized } = makeService({});
    await finalized(tx, {
      id: "wf1", schoolId: "A", type: "CBT_EXAM_PUBLISH", state: "APPROVED", payload: { examId: "e1" }, initiatorId: "t1",
    });
    // Standalone publish AUTO-RELEASES (releasedAt set) so the quick-quiz flow
    // stays one step; scheduled exams publish without releasedAt instead.
    expect(examUpdateMany).toHaveBeenCalledWith({
      where: { id: "e1", status: "PENDING_APPROVAL" },
      data: { status: "PUBLISHED", releasedAt: expect.any(Date) },
    });
    await finalized(tx, {
      id: "wf2", schoolId: "A", type: "CBT_EXAM_PUBLISH", state: "REJECTED", payload: { examId: "e1" }, initiatorId: "t1",
    });
    expect(examUpdateMany).toHaveBeenLastCalledWith({
      where: { id: "e1", status: "PENDING_APPROVAL" },
      data: { status: "DRAFT" },
    });
  });

  it("direct status change can only CLOSE a published exam — never publish", async () => {
    const { service, examUpdateMany } = makeService({
      exam: { ...draftExam, status: "PUBLISHED", answerRelease: "HIDDEN", answersReleasedAt: null, classId: null, questionCount: 5, durationMinutes: 30, startAt: new Date(), endAt: new Date() },
    });
    await service.setExamStatus(admin(), "e1", "CLOSED");
    expect(examUpdateMany).toHaveBeenCalledWith({
      where: { id: "e1", status: "PUBLISHED" },
      data: { status: "CLOSED" },
    });
  });
});

describe("CbtService — gated answer-key release", () => {
  const closedExam = {
    id: "e1", title: "Mock", bankId: "b1", createdById: "t1", status: "CLOSED",
    answerRelease: "HIDDEN", answersReleasedAt: null,
    endAt: new Date(Date.now() - 3_600_000),
  };

  it("release can't be requested while the exam window is still open", async () => {
    const { service } = makeService({
      exam: { ...closedExam, status: "PUBLISHED", endAt: new Date(Date.now() + 3_600_000) },
    });
    await expect(service.requestAnswerRelease(teacher("t1"), "e1")).rejects.toBeInstanceOf(ConflictException);
  });

  it("requestAnswerRelease claims the key and routes a CBT_ANSWER_RELEASE request to the principal", async () => {
    const { service, workflow, examUpdateMany } = makeService({ exam: closedExam });
    const res = await service.requestAnswerRelease(teacher("t1"), "e1");
    expect(res).toEqual({ pendingApproval: true, requestId: "wf1" });
    expect(examUpdateMany).toHaveBeenCalledWith({
      where: { id: "e1", answerRelease: "HIDDEN" },
      data: { answerRelease: "REQUESTED" },
    });
    const args = (workflow.createRequest as jest.Mock).mock.calls[0][1];
    expect(args.type).toBe("CBT_ANSWER_RELEASE");
    expect(args.stages).toEqual([
      expect.objectContaining({ key: "PRINCIPAL", permission: "workflow.review.principal" }),
    ]);
  });

  it("a second request is refused once the key is already requested/released", async () => {
    const { service } = makeService({ exam: { ...closedExam, answerRelease: "REQUESTED" }, examUpdateCount: 0 });
    await expect(service.requestAnswerRelease(teacher("t1"), "e1")).rejects.toBeInstanceOf(ConflictException);
  });

  it("the finalized reactor releases the key on APPROVED (stamped) and hides it again on REJECTED", async () => {
    const { tx, examUpdateMany, finalized } = makeService({});
    await finalized(tx, {
      id: "wf1", schoolId: "A", type: "CBT_ANSWER_RELEASE", state: "APPROVED", payload: { examId: "e1" }, initiatorId: "t1",
    });
    expect(examUpdateMany).toHaveBeenCalledWith({
      where: { id: "e1", answerRelease: "REQUESTED" },
      data: { answerRelease: "RELEASED", answersReleasedAt: expect.any(Date) },
    });
    await finalized(tx, {
      id: "wf2", schoolId: "A", type: "CBT_ANSWER_RELEASE", state: "REJECTED", payload: { examId: "e1" }, initiatorId: "t1",
    });
    expect(examUpdateMany).toHaveBeenLastCalledWith({
      where: { id: "e1", answerRelease: "REQUESTED" },
      data: { answerRelease: "HIDDEN" },
    });
  });

  it("a finished sitting shows the score but withholds every answerIndex until the key is RELEASED", async () => {
    const base = {
      sitting: {
        id: "s1", examId: "e1", studentId: "stu1", status: "SUBMITTED",
        startedAt: new Date(), submittedAt: new Date(),
        questionIds: ["q1"], answers: { q1: 1 }, score: 1, total: 1,
      },
      questions: [{ id: "q1", prompt: "2+2?", choices: ["3", "4"], answerIndex: 1 }],
    };
    const hidden = makeService({
      ...base,
      exam: { id: "e1", title: "Mock", durationMinutes: 30, endAt: new Date(), answerRelease: "HIDDEN" },
    });
    const viewHidden = await hidden.service.getSitting(teacher("stu1"), "s1");
    expect(viewHidden.score).toBe(1);
    expect(viewHidden.answersReleased).toBe(false);
    expect(viewHidden.questions[0]!.answerIndex).toBeNull();

    const released = makeService({
      ...base,
      exam: { id: "e1", title: "Mock", durationMinutes: 30, endAt: new Date(), answerRelease: "RELEASED" },
    });
    const viewReleased = await released.service.getSitting(teacher("stu1"), "s1");
    expect(viewReleased.answersReleased).toBe(true);
    expect(viewReleased.questions[0]!.answerIndex).toBe(1);
  });

  // --- level targeting: ONE bank serves SS1A / SS2A / SS3A --------------------

  it("an exam draws ONLY its class's level (plus any-level questions)", async () => {
    // The accuracy guarantee: a shared "Physics" bank must never hand an SS1
    // pupil an SS3 question. Level comes from Class.level, and the pool predicate
    // is (level = classLevel OR level IS NULL).
    const { service, tx } = makeService({
      bank: { id: "b1", name: "Physics", subject: "Physics", createdById: "t1", subjectId: "sub-phy" },
      taught: [{ subjectId: "sub-phy" }],
      teachesLookup: true,
      klass: { id: "ss1a", level: 1 },
      questionCount: 9,
    });
    await service.createExam({ ...teacher(), permissions: ["cbt.manage"] }, {
      bankId: "b1", title: "Physics SS1 mock", classId: "ss1a",
      questionCount: 5, durationMinutes: 30,
      startAt: new Date(Date.now() + 3600_000).toISOString(),
      endAt: new Date(Date.now() + 7200_000).toISOString(),
    });
    // The availability count that sized the paper was level-filtered.
    const call = (tx.cbtQuestion.count as jest.Mock).mock.calls.at(-1)?.[0];
    expect(call.where).toMatchObject({ bankId: "b1", OR: [{ level: 1 }, { level: null }] });
  });

  it("refuses an exam when the bank has nothing at that class's level", async () => {
    const { service } = makeService({
      bank: { id: "b1", name: "Physics", subject: "Physics", createdById: "t1", subjectId: "sub-phy" },
      taught: [{ subjectId: "sub-phy" }],
      teachesLookup: true,
      klass: { id: "ss1a", level: 1 },
      questionCount: 0, // nothing matches this level
    });
    await expect(
      service.createExam({ ...teacher(), permissions: ["cbt.manage"] }, {
        bankId: "b1", title: "Physics SS1 mock", classId: "ss1a",
        questionCount: 5, durationMinutes: 30,
        startAt: new Date(Date.now() + 3600_000).toISOString(),
        endAt: new Date(Date.now() + 7200_000).toISOString(),
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it("a blueprint asking for more than a topic holds is REFUSED", async () => {
    // A paper definition must never promise coverage the bank cannot deliver.
    const { service } = makeService({
      bank: { id: "b1", name: "Physics", subject: "Physics", createdById: "t1", subjectId: "sub-phy" },
      taught: [{ subjectId: "sub-phy" }],
      teachesLookup: true,
      klass: { id: "ss2a", level: 2 },
      questionCount: 4, // every topic count resolves to 4
    });
    await expect(
      service.createExam({ ...teacher(), permissions: ["cbt.manage"] }, {
        bankId: "b1", title: "Physics SS2 mock", classId: "ss2a",
        questionCount: 10, durationMinutes: 30,
        startAt: new Date(Date.now() + 3600_000).toISOString(),
        endAt: new Date(Date.now() + 7200_000).toISOString(),
        blueprint: [{ topic: "Waves", count: 10 }],
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it("a blueprint rejects a duplicated topic", async () => {
    const { service } = makeService({
      bank: { id: "b1", name: "Physics", subject: "Physics", createdById: "t1", subjectId: "sub-phy" },
      taught: [{ subjectId: "sub-phy" }],
      teachesLookup: true,
      klass: { id: "ss2a", level: 2 },
      questionCount: 50,
    });
    await expect(
      service.createExam({ ...teacher(), permissions: ["cbt.manage"] }, {
        bankId: "b1", title: "dup", classId: "ss2a",
        questionCount: 4, durationMinutes: 30,
        startAt: new Date(Date.now() + 3600_000).toISOString(),
        endAt: new Date(Date.now() + 7200_000).toISOString(),
        blueprint: [{ topic: "Waves", count: 2 }, { topic: "waves", count: 2 }],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("questions persist their level + topic tags", async () => {
    const { service, tx } = makeService({
      bank: { id: "b1", createdById: "t1", subjectId: "sub-phy" },
      taught: [{ subjectId: "sub-phy" }],
    });
    await service.addQuestions({ ...teacher(), permissions: ["cbt.manage"] }, "b1", [
      { prompt: "Ohm's law?", choices: ["a", "b"], answerIndex: 0, level: 1, topic: " Electricity " },
    ]);
    expect(tx.cbtQuestion.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: [expect.objectContaining({ level: 1, topic: "Electricity" })] }),
    );
  });
});
