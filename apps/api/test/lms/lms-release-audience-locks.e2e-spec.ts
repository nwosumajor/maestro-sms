// Scheduled release, work for some pupils only, unlock-in-order, the late-work
// rule, deadline reminders, a guardian's view of one child and a pupil's file
// answer — driven through the REAL service on a real database, because each is
// a rule enforced at several doors and only the doors can prove it.
import { GRADE_COMPONENTS } from "@sms/types";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { LmsContentService } from "../../src/lms/lms-content.service";
import { WorkflowService } from "../../src/workflow/workflow.service";
import { WorkflowHooksService } from "../../src/workflow/workflow-hooks.service";
import { TermResultService } from "../../src/gradebook/term-result.service";
import { StubStorageProvider } from "../../src/documents/storage.provider";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import type { Principal } from "../../src/integrity/integrity.foundation";

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("LMS release, audience, unlock order, late work, reminders, a guardian's view", () => {
  let admin: Pool;
  let svc: LmsContentService;
  const sent: Array<{ recipientId: string; type: string; title: string; body: string }> = [];

  const SA = randomUUID();
  const T = randomUUID();
  const PR = randomUUID();
  const HT = randomUUID();
  const S1 = randomUUID();
  const S2 = randomUUID();
  const S3 = randomUUID(); // joins the class part-way through
  const G2 = randomUUID(); // guardian of S2 only
  const CLS = randomUUID();
  const fixtureRoles: string[] = [];

  const teacher = (): Principal => ({ userId: T, schoolId: SA, roles: ["teacher"], permissions: [] });
  const principal = (): Principal => ({ userId: PR, schoolId: SA, roles: ["principal"], permissions: ["workflow.review", "workflow.review.principal"] });
  const headTeacher = (): Principal => ({ userId: HT, schoolId: SA, roles: ["head_teacher"], permissions: ["workflow.review", "workflow.review.head"] });
  const pupil = (u: string): Principal => ({ userId: u, schoolId: SA, roles: ["student"], permissions: [] });
  const guardian = (): Principal => ({ userId: G2, schoolId: SA, roles: ["parent"], permissions: [] });

  const hour = 3_600_000;
  const iso = (msFromNow: number) => new Date(Date.now() + msFromNow).toISOString();

  /** Author, submit, and clear both approval stages. */
  const live = async (input: Parameters<LmsContentService["createContent"]>[1]) => {
    const c = await svc.createContent(teacher(), input);
    await svc.submitForApproval(teacher(), c.id);
    await svc.review(headTeacher(), c.id, "APPROVE", "ok");
    return svc.review(principal(), c.id, "APPROVE", "ok");
  };
  const lesson = (title: string, extra: Record<string, unknown> = {}) => ({
    classId: CLS, type: "LESSON" as const, title,
    body: { kind: "LESSON" as const, blocks: [{ type: "paragraph" as const, text: title }] }, ...extra,
  });
  const QUIZ = {
    kind: "QUIZ" as const,
    quiz: { questions: [{ id: "q1", type: "MCQ" as const, prompt: "2+2?", options: ["3", "4"], answer: "1" }] },
  };
  const ids = (xs: Array<{ id: string }>) => xs.map((x) => x.id);
  const toldTo = () => sent.map((m) => m.recipientId).sort();

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    await admin.query(`INSERT INTO school (id,name,slug,"updatedAt") VALUES ($1,'LR',$2,now())`, [SA, "lr-" + SA]);
    for (const [u, name] of [[T, "Teach"], [PR, "Principal"], [HT, "Head"], [S1, "Ada"], [S2, "Bola"], [G2, "Mrs Bola"]] as const) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, SA, u + "@t", name]);
    }
    await admin.query(`INSERT INTO class (id,"schoolId",name,"supervisorId","updatedAt") VALUES ($1,$2,'JSS1',$3,now())`, [CLS, SA, T]);
    for (const s of [S1, S2]) {
      await admin.query(`INSERT INTO enrollment (id,"schoolId","classId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), SA, CLS, s]);
    }
    await admin.query(`INSERT INTO parent_child (id,"schoolId","parentId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), SA, G2, S2]);
    for (const [role, perm, holder] of [
      ["lr-head-" + SA.slice(0, 8), "workflow.review.head", HT],
      ["lr-principal-" + SA.slice(0, 8), "workflow.review.principal", PR],
    ] as const) {
      const roleId = randomUUID();
      fixtureRoles.push(roleId);
      await admin.query(`INSERT INTO role (id,name) VALUES ($1,$2)`, [roleId, role]);
      await admin.query(`INSERT INTO permission (id,key) VALUES ($1,$2) ON CONFLICT (key) DO NOTHING`, [randomUUID(), perm]);
      await admin.query(`INSERT INTO role_permission ("roleId","permissionId") SELECT $1,p.id FROM permission p WHERE p.key = $2`, [roleId, perm]);
      await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), SA, holder, roleId]);
    }

    const tenant = new PrismaTenantService() as never;
    // A notifier that RECORDS — who is told is half of what is under test.
    const notifier = { enqueue: async (_c: unknown, m: { recipientId: string; type: string; title: string; body: string }) => void sent.push(m) } as never;
    const hooks = new WorkflowHooksService();
    const workflow = new WorkflowService(tenant, hooks, { enqueueMany: async () => undefined } as never, { download: async () => null, presignUpload: async () => ({ url: "" }), presignDownload: async () => ({ url: "" }), delete: async () => undefined } as never, { record: async () => undefined } as never);
    const termResults = new TermResultService(tenant, new AuditLogService() as never, workflow, hooks, { academicInTx: async () => ({ calendarTemplate: "THREE_TERM", grading: { components: GRADE_COMPONENTS } }), academicForSchool: async () => ({ calendarTemplate: "THREE_TERM", grading: { components: GRADE_COMPONENTS } }) } as never, notifier as never);
    svc = new LmsContentService(tenant, new AuditLogService() as never, workflow, notifier, new StubStorageProvider(), termResults);
  });

  beforeEach(() => {
    sent.length = 0;
  });

  afterAll(async () => {
    for (const t of ["lms_content_revision", "xapi_statement", "lms_submission", "lms_progress", "quiz_attempt", "lms_content", "lms_module", "workflow_audit_log", "workflow_request", "pending_upload"]) {
      await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [SA]).catch(() => undefined);
    }
    for (const t of ["parent_child", "enrollment", "class", "audit_log", "user_role"]) {
      await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [SA]);
    }
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [SA]);
    await admin.query(`DELETE FROM role_permission WHERE "roleId" = ANY($1)`, [fixtureRoles]);
    await admin.query(`DELETE FROM role WHERE id = ANY($1)`, [fixtureRoles]);
    await admin.query(`DELETE FROM school WHERE id = $1`, [SA]);
    await admin.end();
    await prisma.$disconnect();
  });

  // ---------------------------------------------------------------------------
  it("a SCHEDULED item is invisible to pupils and their guardians at every door, and nobody is told, until its time", async () => {
    const c = await live(lesson("Monday's lesson", { publishAt: iso(48 * hour) }));
    expect(c.status).toBe("PUBLISHED");
    expect(sent).toHaveLength(0); // approved, but not yet released: no notice

    expect(ids(await svc.listContent(pupil(S1), CLS))).not.toContain(c.id);
    expect((await svc.myLearning(pupil(S1))).items.map((i) => i.id)).not.toContain(c.id);
    await expect(svc.getContent(pupil(S1), c.id)).rejects.toThrow(/not found/i);
    await expect(svc.markComplete(pupil(S1), c.id)).rejects.toThrow(/not found/i);
    expect(ids(await svc.listContent(guardian(), CLS))).not.toContain(c.id);
    // The teacher still sees it, with its release time.
    expect((await svc.getContent(teacher(), c.id)).publishAt).not.toBeNull();

    // The release time is reached: visible at once, and the sweep's notice goes
    // to the class and its guardians ONCE.
    await svc.updateDelivery(teacher(), c.id, { publishAt: iso(-60_000) });
    expect(ids(await svc.listContent(pupil(S1), CLS))).toContain(c.id);
    const first = await svc.sendReleaseNotice(SA, c.id);
    expect(first).toMatchObject({ claimed: true, told: 3, failed: 0 });
    expect(toldTo()).toEqual([S1, S2, G2].sort());
    expect(await svc.sendReleaseNotice(SA, c.id)).toMatchObject({ claimed: false, told: 0 });
  });

  it("an item released at approval is told then and NEVER again by the sweep", async () => {
    const c = await live(lesson("Released now"));
    expect(toldTo()).toEqual([S1, S2, G2].sort());
    sent.length = 0;
    expect(await svc.sendReleaseNotice(SA, c.id)).toMatchObject({ claimed: false });
    expect(sent).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  it("work set for ONE pupil is hidden from a classmate at every door, seen by their guardian, and told only to them", async () => {
    const q = await live({ classId: CLS, type: "QUIZ", title: "Catch-up quiz", body: QUIZ, audienceStudentIds: [S2] });
    expect(toldTo()).toEqual([S2, G2].sort());

    expect(ids(await svc.listContent(pupil(S1), CLS))).not.toContain(q.id);
    await expect(svc.getContent(pupil(S1), q.id)).rejects.toThrow(/not found/i);
    await expect(svc.attemptQuiz(pupil(S1), q.id, { q1: "1" })).rejects.toThrow(/not found/i);
    expect(ids(await svc.listContent(pupil(S2), CLS))).toContain(q.id);
    expect(ids(await svc.listContent(guardian(), CLS))).toContain(q.id);
    // A pupil is never shown who else was given the work.
    expect((await svc.getContent(pupil(S2), q.id)).audienceStudentIds).toEqual([]);

    // Adding a pupil to a LIVE item tells that pupil (only).
    sent.length = 0;
    await svc.updateDelivery(teacher(), q.id, { audienceStudentIds: [S2, S1] });
    expect(toldTo()).toEqual([S1]);
    expect(ids(await svc.listContent(pupil(S1), CLS))).toContain(q.id);
  });

  it("refuses an audience naming somebody who is not on the class's roll", async () => {
    await expect(svc.createContent(teacher(), lesson("x", { audienceStudentIds: [G2] }))).rejects.toThrow(/not on this class's roll/);
  });

  // ---------------------------------------------------------------------------
  it("a SEQUENTIAL module locks the next item until the earlier one is done, says what to finish, and unlocks", async () => {
    const mod = await svc.createModule(teacher(), CLS, { title: "Fractions", sequential: true });
    const l1 = await live(lesson("Read: halves"));
    const q1 = await live({ classId: CLS, type: "QUIZ", title: "Halves quiz", body: QUIZ });
    await svc.assignContentModule(teacher(), l1.id, mod.id);
    await svc.assignContentModule(teacher(), q1.id, mod.id);

    const listed = (await svc.listContent(pupil(S1), CLS)).find((x) => x.id === q1.id)!;
    expect(listed.locked).toBe("Finish “Read: halves” first.");
    await expect(svc.getContent(pupil(S1), q1.id)).rejects.toThrow("Finish “Read: halves” first.");
    await expect(svc.attemptQuiz(pupil(S1), q1.id, { q1: "1" })).rejects.toThrow(/Finish/);

    await svc.markComplete(pupil(S1), l1.id);
    expect((await svc.getContent(pupil(S1), q1.id)).locked).toBeNull();

    // S2 has done nothing — still locked for them; locks are per pupil.
    await expect(svc.getContent(pupil(S2), q1.id)).rejects.toThrow(/Finish/);

    // REORDERED in one statement: the quiz first now, so for a pupil who has
    // done neither, the LESSON is what waits behind it.
    await svc.reorderModule(teacher(), mod.id, [q1.id, l1.id]);
    const order = (await svc.listContent(teacher(), CLS)).filter((x) => x.moduleId === mod.id);
    expect(Object.fromEntries(order.map((x) => [x.id, x.moduleOrder]))).toEqual({ [q1.id]: 0, [l1.id]: 1 });
    await expect(svc.getContent(pupil(S2), l1.id)).rejects.toThrow("Finish “Halves quiz” first.");
    await expect(svc.reorderModule(teacher(), mod.id, [q1.id])).rejects.toThrow(/every item in this module exactly once/);
    await expect(svc.attemptQuiz(pupil(S1), q1.id, { q1: "1" })).resolves.toMatchObject({ score: 1 });
  });

  // ---------------------------------------------------------------------------
  it("an assignment that does not accept late work REFUSES it — the setting is now a rule", async () => {
    const a = await live({
      classId: CLS, type: "ASSIGNMENT", title: "Essay",
      body: { kind: "ASSIGNMENT", instructions: "Write", dueAt: iso(-hour), points: 10 },
    });
    await expect(svc.submitAssignment(pupil(S1), a.id, { text: "late" })).rejects.toThrow(/does not accept late work/);
  });

  it("late work under a penalty keeps the penalty AS IT STOOD, and a teacher can waive it", async () => {
    const a = await live({
      classId: CLS, type: "ASSIGNMENT", title: "Report",
      body: { kind: "ASSIGNMENT", instructions: "Write", dueAt: iso(-(36 * hour)), allowLate: true, points: 10, latePenalty: { percentPerDay: 10, maxPercent: 30 } },
    });
    const sub = await svc.submitAssignment(pupil(S1), a.id, { text: "here it is" });
    expect(sub).toMatchObject({ late: true, penaltyPercent: 20 }); // 36h late = 2 days
    const graded = await svc.gradeSubmission(teacher(), sub.id, { grade: 10 });
    expect(graded.effectiveGrade).toBe(8);
    expect((await svc.gradeSubmission(teacher(), sub.id, { grade: 10, waivePenalty: true })).effectiveGrade).toBe(10);
  });

  it("an empty submission is refused in words; a file key minted for ANOTHER pupil is refused", async () => {
    const a = await live({
      classId: CLS, type: "ASSIGNMENT", title: "Photo answer",
      body: { kind: "ASSIGNMENT", instructions: "Show working", dueAt: iso(48 * hour) },
    });
    await expect(svc.submitAssignment(pupil(S1), a.id, {})).rejects.toThrow(/empty/);
    const othersKey = `lms/${SA}/${a.id}/sub/${S2}/1_photo.jpg`;
    await expect(svc.submitAssignment(pupil(S1), a.id, { fileKey: othersKey })).rejects.toThrow(/not uploaded for this assignment/);
  });

  // ---------------------------------------------------------------------------
  it("DUE SOON goes only to pupils who have not done it; OVERDUE also to their guardians; each ONCE", async () => {
    const a = await live({
      classId: CLS, type: "ASSIGNMENT", title: "Worksheet 3",
      body: { kind: "ASSIGNMENT", instructions: "Do it", dueAt: iso(2 * hour), allowLate: true },
    });
    await svc.submitAssignment(pupil(S1), a.id, { text: "done" });
    // DONE IS ONE RULE: handing it in is doing it — on the pupil's own list and
    // in class progress, as it already is in the unlock order and for a parent.
    const mine = (await svc.myLearning(pupil(S1))).items.find((i) => i.id === a.id)!;
    expect(mine.completed).toBe(true);
    const before = (await svc.myLearning(pupil(S2))).items.find((i) => i.id === a.id)!;
    expect(before.completed).toBe(false);
    sent.length = 0;
    expect(await svc.sendDueReminder(SA, a.id, "DUE_SOON")).toMatchObject({ claimed: true, outstanding: 1, told: 1 });
    expect(toldTo()).toEqual([S2]);
    expect(sent[0].type).toBe("LMS_DUE_SOON");
    expect(await svc.sendDueReminder(SA, a.id, "DUE_SOON")).toMatchObject({ claimed: false, told: 0 });

    sent.length = 0;
    expect(await svc.sendDueReminder(SA, a.id, "OVERDUE")).toMatchObject({ claimed: true, outstanding: 1, told: 2 });
    expect(toldTo()).toEqual([S2, G2].sort());
    expect(sent.find((m) => m.recipientId === G2)!.title).toMatch(/^Bola: /); // names the child
    expect(sent.find((m) => m.recipientId === S2)!.body).toMatch(/can still be handed in late/);
  });

  // ---------------------------------------------------------------------------
  it("work set BEFORE a pupil joined the class is not theirs: not in their to-do, their parent's view, or their progress", async () => {
    // The class row is permanent: last year's homework is still in it.
    const old = await live({
      classId: CLS, type: "ASSIGNMENT", title: "Last year's essay",
      body: { kind: "ASSIGNMENT", instructions: "Write", dueAt: iso(-hour) },
    });
    // A pupil arrives AFTER it was set and fell due.
    await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,'Chi','x',now())`, [S3, SA, S3 + "@t"]);
    await admin.query(`INSERT INTO enrollment (id,"schoolId","classId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), SA, CLS, S3]);

    expect((await svc.myLearning(pupil(S3))).items.map((i) => i.id)).not.toContain(old.id);
    expect((await svc.childWork(pupil(S3), S3)).items.map((i) => i.id)).not.toContain(old.id);
    const prog = await svc.classProgress(teacher(), CLS);
    const total = (sid: string) => prog.students.find((x) => x.studentId === sid)!.total;
    expect(total(S3)).toBeLessThan(total(S1)); // S1 was here for it; S3 was not
    // …and the newcomer still has what was set since they arrived.
    const fresh = await live(lesson("Welcome, Chi"));
    expect((await svc.myLearning(pupil(S3))).items.map((i) => i.id)).toContain(fresh.id);
  });

  it("a guardian sees their child's work and its state; a classmate cannot read another pupil's", async () => {
    const view = await svc.childWork(guardian(), S2);
    expect(view.studentName).toBe("Bola");
    const sheet = view.items.find((i) => i.title === "Worksheet 3")!;
    expect(sheet.state).toBe("TO_DO");
    const catchUp = view.items.find((i) => i.title === "Catch-up quiz");
    expect(catchUp?.state).toBe("TO_DO"); // set for Bola
    await expect(svc.childWork(pupil(S1), S2)).rejects.toThrow(/not found/i);
    await expect(svc.childWork(guardian(), S1)).rejects.toThrow(/not found/i);
  });
});
