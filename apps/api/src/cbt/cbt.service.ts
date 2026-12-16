// =============================================================================
// CbtService — computer-based mock exams with absolute server authority
// =============================================================================
// The Games/Integrity posture applied to testing: a question's answerIndex is
// NEVER serialized to a student until their sitting is submitted; the window
// and duration are validated server-side from the sitting's own startedAt;
// question sampling/shuffling happens here. Students see only their OWN
// sitting (404-not-403); staff (cbt.manage) see everything in their tenant.
// Mutations audited. Auto-marks are numbers staff review — no automated
// consequence attaches to them (Golden Rule #8).

import { SchoolRegionService } from "../foundation/school-region.service";
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Optional,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@sms/db";
import { randomUUID } from "node:crypto";
import { CBT_ANSWER_RELEASE_CHAIN } from "@sms/types";
import {
  CBT_PERMISSIONS,
  CBT_BLUEPRINT_MAX_ITEMS,
  CBT_QUESTION_TYPES,
  CBT_THEORY_ANSWER_MAX,
  CBT_INTEGRITY_BATCH_MAX,
  CBT_INTEGRITY_FOCUS_ALERT_COUNT,
  CBT_INTEGRITY_FOCUS_ALERT_MS,
  CBT_INTEGRITY_LONG_ABSENCE_MS,
  gradeComponentMax,
} from "@sms/types";
import type {
  CbtAuthoringOptionsDto,
  CbtBankDto,
  CbtExamDto,
  CbtExamResultsDto,
  CbtSittingViewDto,
  CbtSyncAnswerInput,
  CbtSyncResultDto,
  CbtBankQuestionsDto,
  CbtBlueprintItem,
  CbtAvailabilityDto,
  CbtMarkingQueueDto,
  CbtMarkingProgressDto,
  CbtIntegrityEventInput,
  CbtIntegritySummaryDto,
  CbtExamPageDto,
} from "@sms/types";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type ConsentService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
  type TenantTx,
} from "../integrity/integrity.foundation";
import { CONSENT_SERVICE } from "../integrity/integrity.constants";
import { WorkflowService } from "../workflow/workflow.service";
import { WorkflowHooksService } from "../workflow/workflow-hooks.service";
import { TermResultService } from "../gradebook/term-result.service";
import { NotificationService } from "../notifications/notification.service";
import { BrandingService } from "../branding/branding.service";
import { renderPaperPdf } from "./paper-pdf";
import { SUBMIT_GRACE_MS } from "../common/exam-grace";

/** How long after an exam ends answers given offline may still reach the school (a power cut, not a week). */
export const OFFLINE_EXAM_SYNC_WINDOW_MS = 8 * 3_600_000;
import { likeLiteral } from "../common/like-literal";


/** Roles whose CBT authoring is school-wide; every other cbt.manage holder
 *  (i.e. a teacher) is scoped to the subjects/classes they actually teach. */
const SCHOOL_WIDE_ROLES = new Set(["school_admin", "principal"]);

interface QuestionInput {
  prompt: string;
  choices: string[];
  answerIndex: number;
  /** Curriculum level this question targets; null/undefined = any level. */
  level?: number | null;
  /** Optional syllabus topic, used by exam blueprints. */
  topic?: string | null;
  /** OBJECTIVE (default) or THEORY. */
  type?: string | null;
  /** THEORY only: marks this answer can score. */
  maxMarks?: number | null;
  /** THEORY only: the mark scheme. Marker-only, never sent to a candidate. */
  markGuide?: string | null;
}

/**
 * What a script actually scored: its objective part plus every theory mark a
 * human has awarded.
 *
 * `cbt_sitting.score` holds the OBJECTIVE part only — deliberately, because it
 * is written when the candidate submits and theory is marked later. `provisional`
 * exists to say "not final yet". The bug this function exists to prevent is what
 * happened once marking FINISHED: `provisional` went false and the objective-only
 * number was then presented as the final score, which is exactly what the
 * comment on `markingProgress` forbids. Measured live on a 2-question paper —
 * 1 objective + a 10-mark theory answer marked 8 — the candidate had scored 9
 * of 11 and was shown 1 of 11, on their own results screen.
 *
 * `recordGrades` had it right all along and computed the same sum itself, so the
 * FILED grade was correct (49.09/60 = 9/11 scaled) while every human-facing
 * number disagreed with it. Hence one function, named, that a third caller will
 * find.
 */
export function scriptScore(objective: number | null, theoryMarks: number): number {
  return (objective ?? 0) + theoryMarks;
}

/**
 * One page of the staff exam console. A cap is safe only when the total is
 * returned and the filter runs in SQL — both of which this list lacked.
 */
const EXAM_PAGE_SIZE = 100;

@Injectable()
export class CbtService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly workflow: WorkflowService,
    // One-way dependency: CBT pushes scores INTO the gradebook. The gradebook
    // knows nothing about CBT, so there is no cycle.
    private readonly termResults: TermResultService,
    private readonly notifications: NotificationService,
    private readonly region: SchoolRegionService,
    // The SAME consent service the assessment path uses. Provided globally by
    // FoundationModule, so this adds no module coupling.
    @Inject(CONSENT_SERVICE) private readonly consent: ConsentService,
    hooks: WorkflowHooksService,
    // LAST and @Optional, like every other PDF here: a branding lookup must
    // never be the reason an invigilator cannot print a paper.
    @Optional() private readonly branding?: BrandingService,
  ) {
    // Maker-checker reactors, run in the SAME tenant tx as the workflow
    // transition (atomic). Both are idempotent: the status-guarded updateMany
    // only moves a row that is still in the claimed state, so a replay (or a
    // later board veto re-firing REJECTED) is a no-op.
    hooks.onFinalized(async (tx, req) => {
      if (req.type !== "CBT_EXAM_PUBLISH" && req.type !== "CBT_ANSWER_RELEASE") return;
      const examId = (req.payload as { examId?: string } | null)?.examId;
      if (!examId) return;
      const approved = req.state === "APPROVED";
      if (req.type === "CBT_EXAM_PUBLISH") {
        // APPROVED → the exam goes live; REJECTED → back to DRAFT for rework.
        // A STANDALONE publish (this path) also AUTO-RELEASES it (releasedAt set)
        // so the quick-quiz flow stays one step — students may sit as soon as the
        // window opens. SCHEDULED exams instead publish via the exam-schedule
        // approval WITHOUT releasedAt and wait for a day-of release.
        const res = await tx.cbtExam.updateMany({
          where: { id: examId, status: "PENDING_APPROVAL" },
          data: approved ? { status: "PUBLISHED", releasedAt: new Date() } : { status: "DRAFT" },
        });
        if (res.count === 0) return;
        await this.audit.record(
          {
            actorId: req.initiatorId,
            action: approved ? "cbt.exam.publish.approved" : "cbt.exam.publish.rejected",
            entity: "cbt",
            entityId: examId,
            schoolId: req.schoolId,
            metadata: { requestId: req.id },
          },
          tx,
        );
      } else {
        // APPROVED → students may now see the answer key; REJECTED → key stays
        // hidden and the teacher may re-request.
        const res = await tx.cbtExam.updateMany({
          where: { id: examId, answerRelease: "REQUESTED" },
          data: approved
            ? { answerRelease: "RELEASED", answersReleasedAt: new Date() }
            : { answerRelease: "HIDDEN" },
        });
        if (res.count === 0) return;
        await this.audit.record(
          {
            actorId: req.initiatorId,
            action: approved ? "cbt.exam.answers.released" : "cbt.exam.answers.release_rejected",
            entity: "cbt",
            entityId: examId,
            schoolId: req.schoolId,
            metadata: { requestId: req.id },
          },
          tx,
        );
      }
    });
  }

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  private isSchoolWide(p: Principal): boolean {
    return p.roles.some((r) => SCHOOL_WIDE_ROLES.has(r));
  }

  /** The distinct curriculum subjects this teacher teaches (classSubjectTeacher). */
  private async taughtSubjectIds(tx: TenantTx, p: Principal): Promise<Set<string>> {
    const rows = await tx.classSubjectTeacher.findMany({
      where: { teacherId: p.userId },
      select: { subjectId: true },
    });
    return new Set(rows.map((r) => r.subjectId));
  }

  /** May the caller author against this bank? School-wide staff: any bank.
   *  A teacher: banks they created, or banks for a subject they teach. */
  /**
   * Correct a bank's name or its subject.
   *
   * A BANK COULD BE CREATED AND NEVER PUT RIGHT — no update, no delete — and
   * the subject is not a label here, it is the ACCESS KEY and the GRADEBOOK
   * COLUMN. `canTouchBank` decides who may edit a bank from `bank.subjectId`,
   * and `recordExamGrades` reads the same field to decide which subject an
   * exam's marks are written under. So a bank filed under the wrong subject
   * meant, permanently:
   *
   *   - the wrong subject's teachers could edit it and the right one could not
   *     (only its creator kept access, so it is orphaned the day they leave);
   *   - every exam drawn from it wrote its marks into the WRONG subject's
   *     gradebook column, onto pupils' report cards.
   *
   * THE SAME AUTHORISATION AS EVERY OTHER BANK WRITE — `canTouchBank`, so a
   * teacher may only correct a bank they could already edit — AND the same
   * check `createBank` makes on the DESTINATION: a teacher may not move a bank
   * into a subject they do not teach, which would otherwise be a way to hand
   * one to somebody else, or to take one.
   *
   * IT DOES NOT REACH MARKS ALREADY RECORDED. A `subject_result` row is the
   * record of what was entered; correcting the bank fixes where the NEXT exam
   * lands, and the caller is told so rather than left to assume either way.
   */
  async updateBank(
    p: Principal,
    id: string,
    input: { name?: string; subjectId?: string },
  ): Promise<CbtBankDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const bank = await tx.cbtQuestionBank.findFirst({ where: { id } });
      // 404-not-403, like every other read of a bank on this surface.
      if (!bank || !(await this.canTouchBank(tx, p, bank))) throw new NotFoundException("Bank not found");
      this.assertNotAPlatformBank(bank);

      let subjectLabel: string | undefined;
      if (input.subjectId && input.subjectId !== bank.subjectId) {
        if (!this.isSchoolWide(p)) {
          // SECURITY: the DESTINATION is checked, not only the origin. Without
          // it a teacher could move a bank into a colleague's subject — giving
          // one away, or taking one, through an edit.
          const teaches = await tx.classSubjectTeacher.findFirst({
            where: { teacherId: p.userId, subjectId: input.subjectId },
            select: { id: true },
          });
          if (!teaches) throw new NotFoundException("Subject not found");
        }
        const subject = await tx.subject.findFirst({
          where: { id: input.subjectId },
          select: { name: true },
        });
        if (!subject) throw new NotFoundException("Subject not found");
        // The label is a denormalised copy of the registry name, never user
        // text — the schema comment requires the two stay in step.
        subjectLabel = subject.name;
      }
      const name = input.name?.trim();
      if (name !== undefined && !name) throw new BadRequestException("A bank needs a name");

      const row = await tx.cbtQuestionBank.update({
        where: { id },
        data: {
          ...(name ? { name } : {}),
          ...(subjectLabel ? { subject: subjectLabel, subjectId: input.subjectId } : {}),
        },
      });
      const questionCount = await tx.cbtQuestion.count({ where: { bankId: id } });
      await this.log(tx, p, "cbt.bank.update", id, {
        name: row.name,
        subjectFrom: subjectLabel ? bank.subjectId : null,
        subjectTo: subjectLabel ? input.subjectId : null,
      });
      return {
        id: row.id,
        name: row.name,
        subject: row.subject,
        subjectId: row.subjectId,
        questionCount,
      } as CbtBankDto;
    });
  }

  private async canTouchBank(
    tx: TenantTx,
    p: Principal,
    bank: { createdById: string; subjectId: string | null },
  ): Promise<boolean> {
    if (this.isSchoolWide(p)) return true;
    if (bank.createdById === p.userId) return true;
    if (!bank.subjectId) return false;
    return (await this.taughtSubjectIds(tx, p)).has(bank.subjectId);
  }

  /** The curriculum level of a class (Class.level). Null when the class has no
   *  level set, or no class is targeted — which means "draw from everything". */
  private async classLevel(tx: TenantTx, classId: string | null): Promise<number | null> {
    if (!classId) return null;
    const k = await tx.class.findFirst({ where: { id: classId }, select: { level: true } });
    return k?.level ?? null;
  }

  /** The question pool for a bank at a level: questions for THAT level plus
   *  any-level ones. A null level (unlevelled class) draws from the whole bank. */
  private poolWhere(bankId: string, level: number | null, topic?: string) {
    const base: Record<string, unknown> = { bankId };
    if (level !== null) base.OR = [{ level }, { level: null }];
    if (topic !== undefined) base.topic = topic;
    return base;
  }

  /**
   * Validate an exam blueprint against the pool that actually exists. Every line
   * must name a topic with ENOUGH questions at this level, so a paper can never
   * promise 10 "Waves" questions when the bank holds 4. Returns null when no
   * blueprint was supplied (draw at random instead).
   */
  private async validateBlueprint(
    tx: TenantTx,
    bankId: string,
    level: number | null,
    items?: CbtBlueprintItem[] | null,
  ): Promise<CbtBlueprintItem[] | null> {
    if (!items || items.length === 0) return null;
    if (items.length > CBT_BLUEPRINT_MAX_ITEMS) {
      throw new BadRequestException(`A blueprint may have at most ${CBT_BLUEPRINT_MAX_ITEMS} topics`);
    }
    const seen = new Set<string>();
    const out: CbtBlueprintItem[] = [];
    for (const raw of items) {
      const topic = (raw.topic ?? "").trim();
      if (!topic) throw new BadRequestException("Every blueprint line needs a topic");
      if (seen.has(topic.toLowerCase())) throw new BadRequestException(`Topic "${topic}" appears twice in the blueprint`);
      seen.add(topic.toLowerCase());
      if (!Number.isInteger(raw.count) || raw.count < 1) throw new BadRequestException(`"${topic}" needs a positive question count`);
      const have = await tx.cbtQuestion.count({ where: this.poolWhere(bankId, level, topic) });
      if (have < raw.count) {
        throw new ConflictException(
          `"${topic}" has only ${have} question(s) for this class's level — asked for ${raw.count}.`,
        );
      }
      out.push({ topic, count: raw.count });
    }
    return out;
  }

  /**
   * What a teacher can actually draw for a given bank + class. Powers the exam
   * form so the counts are visible BEFORE the paper is defined, instead of the
   * teacher discovering a shortfall at creation time.
   */
  async availability(p: Principal, bankId: string, classId?: string | null): Promise<CbtAvailabilityDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const bank = await tx.cbtQuestionBank.findFirst({ where: { id: bankId } });
      if (!bank) throw new NotFoundException("Bank not found");
      this.assertNotAPlatformBank(bank);
      const canEdit = p.permissions.includes(CBT_PERMISSIONS.CBT_MANAGE) && (await this.canTouchBank(tx, p, bank));
      if (!canEdit && !p.permissions.includes(CBT_PERMISSIONS.CBT_REVIEW)) throw new NotFoundException("Bank not found");
      const level = await this.classLevel(tx, classId ?? null);
      const where = this.poolWhere(bankId, level);
      const [available, grouped] = await Promise.all([
        tx.cbtQuestion.count({ where }),
        // ONE grouped aggregate for every topic — never a query per topic.
        tx.cbtQuestion.groupBy({ by: ["topic"], where, _count: { _all: true } }),
      ]);
      const byTopic = (grouped as { topic: string | null; _count: { _all: number } }[])
        .filter((g) => !!g.topic)
        .map((g) => ({ topic: g.topic as string, available: g._count._all }))
        .sort((a, b) => a.topic.localeCompare(b.topic));
      return { level, available, byTopic };
    });
  }

  // --- banks & questions (staff) ---------------------------------------------

  /** What the caller may author against. School-wide staff: every subject and
   *  class; a teacher: only the (subject, class) pairs they teach. Feeds the
   *  web pickers so the form can only offer what the server will accept. */
  async authoringOptions(p: Principal): Promise<CbtAuthoringOptionsDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      if (this.isSchoolWide(p)) {
        const [subjects, classes] = await Promise.all([
          tx.subject.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } }),
          tx.class.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true, level: true } }),
        ]);
        return {
          schoolWide: true,
          subjects,
          classes: classes.map((c) => ({ id: c.id, name: c.name, level: c.level ?? null, subjectIds: null })),
        };
      }
      const rows = await tx.classSubjectTeacher.findMany({
        where: { teacherId: p.userId },
        select: {
          subjectId: true,
          subject: { select: { name: true } },
          class: { select: { id: true, name: true, level: true } },
        },
      });
      const subjects = new Map<string, { id: string; name: string }>();
      const classes = new Map<string, { id: string; name: string; level: number | null; subjectIds: string[] }>();
      for (const r of rows) {
        subjects.set(r.subjectId, { id: r.subjectId, name: r.subject.name });
        const c = classes.get(r.class.id) ?? { id: r.class.id, name: r.class.name, level: r.class.level ?? null, subjectIds: [] };
        if (!c.subjectIds.includes(r.subjectId)) c.subjectIds.push(r.subjectId);
        classes.set(r.class.id, c);
      }
      const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
      return {
        schoolWide: false,
        subjects: [...subjects.values()].sort(byName),
        classes: [...classes.values()].sort(byName),
      };
    });
  }

  async listBanks(p: Principal): Promise<CbtBankDto[]> {
    // Either permission may list: cbt.manage (authors) or cbt.review (read-only
    // oversight, e.g. the head teacher who approves publishing). Holding neither
    // means the banks don't exist for you.
    const canManage = p.permissions.includes(CBT_PERMISSIONS.CBT_MANAGE);
    const canReview = p.permissions.includes(CBT_PERMISSIONS.CBT_REVIEW);
    if (!canManage && !canReview) throw new NotFoundException("Not found");
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      // A teacher sees banks for subjects they teach, plus their own. School-wide
      // staff AND read-only reviewers see every bank in the school — a head
      // teacher cannot vet what is going to students if they cannot see it.
      // A PLATFORM PAPER IS NOT ONE OF THE SCHOOL'S BANKS, for any reader here
      // — not the head teacher vetting content, not the creator, nobody. It is
      // listed beside the school's own only by an accident of where it has to
      // live, and that is how its answer key came to be one click away.
      const notPlatform = { scholarshipProgramId: null };
      const where =
        this.isSchoolWide(p) || canReview
          ? notPlatform
          : {
              ...notPlatform,
              OR: [
                { createdById: p.userId },
                { subjectId: { in: [...(await this.taughtSubjectIds(tx, p))] } },
              ],
            };
      const banks = await tx.cbtQuestionBank.findMany({ where, orderBy: { createdAt: "desc" } });
      // COUNT ONLY THE BANKS ON THIS PAGE, AND COUNT ROWS RATHER THAN A COLUMN.
      //
      // This was `groupBy({ by: ["bankId"] })` with no `where` at all: every
      // page load aggregated every question the school had ever written,
      // whatever was being shown. Measured as the app role with RLS in force on
      // 200 banks holding 80,000 questions — a busy secondary school's decade,
      // and nothing archives a question bank:
      //
      //   before  103.3 ms, 1,380 buffers   Seq Scan of all 80,000 + HashAggregate
      //   after     3.6 ms,    59 buffers   Index Only Scan on (schoolId, bankId)
      //
      // Two separate wins and both are needed. Scoping to the listed banks lets
      // the (schoolId, bankId) index be used at all; `_count: true` counts ROWS
      // rather than `id`, which is what makes it INDEX-ONLY — counting a column
      // has to visit the heap for every row to read it.
      //
      // An empty page must not become an unfiltered `IN ()`, so it is skipped.
      const bankIds = banks.map((b: { id: string }) => b.id);
      const counts = bankIds.length
        ? await tx.cbtQuestion.groupBy({ by: ["bankId"], where: { bankId: { in: bankIds } }, _count: true })
        : [];
      const countOf = new Map(counts.map((c: { bankId: string; _count: number }) => [c.bankId, c._count]));
      return banks.map((b) => ({
        id: b.id,
        name: b.name,
        subject: b.subject,
        subjectId: b.subjectId,
        questionCount: countOf.get(b.id) ?? 0,
        createdAt: b.createdAt,
      }));
    });
  }

  async createBank(
    p: Principal,
    input: { name: string; subject?: string | null; subjectId?: string | null },
  ): Promise<CbtBankDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const subjectId = input.subjectId ?? null;
      // EVERY bank must name its subject — including one created by school-wide
      // staff. A subject-less bank is invisible and un-fillable to every teacher
      // (access is decided by subject), so it silently becomes admin-only.
      if (!subjectId) throw new BadRequestException("Pick the subject this bank is for");
      if (!this.isSchoolWide(p)) {
        // SECURITY: a teacher authors banks ONLY for a subject they teach —
        // relationship-scoped like grading (classSubjectTeacher is authoritative).
        const teaches = await tx.classSubjectTeacher.findFirst({
          where: { teacherId: p.userId, subjectId },
          select: { id: true },
        });
        if (!teaches) throw new NotFoundException("Subject not found"); // 404-not-403
      }
      const subject = await tx.subject.findFirst({ where: { id: subjectId }, select: { name: true } });
      if (!subject) throw new NotFoundException("Subject not found");
      // The label is a denormalised copy of the registry name, never user text.
      const subjectLabel = subject.name;
      const bank = await tx.cbtQuestionBank.create({
        data: {
          schoolId: p.schoolId,
          name: input.name.trim(),
          subject: subjectLabel,
          subjectId,
          createdById: p.userId,
        },
      });
      await this.log(tx, p, "cbt.bank.create", bank.id, { name: bank.name, subjectId });
      return {
        id: bank.id,
        name: bank.name,
        subject: bank.subject,
        subjectId: bank.subjectId,
        questionCount: 0,
        createdAt: bank.createdAt,
      };
    });
  }

  /** Bulk-add questions (typed rows — the CSV parse happens client-side). */
  /**
   * Read a bank's questions (staff). Two audiences, two visibilities:
   *
   *  - EDITORS (cbt.manage + bank scope: the author, or a teacher of the bank's
   *    subject, or school-wide staff) get `answerIndex` — they must be able to
   *    proofread the key they are responsible for.
   *  - REVIEWERS (cbt.review only, e.g. the head teacher who approves publishing)
   *    get the prompts and choices with `answerIndex: null`. They can judge
   *    question quality and coverage without holding the answer key.
   *
   * 404-not-403 for a bank outside the caller's scope, and every read is audited
   * because question keys are exam-integrity material.
   */
  async getBankQuestions(p: Principal, bankId: string): Promise<CbtBankQuestionsDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const bank = await tx.cbtQuestionBank.findFirst({ where: { id: bankId } });
      if (!bank) throw new NotFoundException("Bank not found");
      this.assertNotAPlatformBank(bank);
      const canEdit =
        p.permissions.includes(CBT_PERMISSIONS.CBT_MANAGE) && (await this.canTouchBank(tx, p, bank));
      // A pure reviewer needs cbt.review; anyone else sees nothing (404-not-403).
      const canReview = p.permissions.includes(CBT_PERMISSIONS.CBT_REVIEW);
      if (!canEdit && !canReview) throw new NotFoundException("Bank not found");
      const rows = await tx.cbtQuestion.findMany({
        where: { bankId },
        orderBy: { createdAt: "asc" },
        select: {
          id: true, prompt: true, choices: true, answerIndex: true,
          type: true, level: true, topic: true, maxMarks: true, markGuide: true,
        },
      });
      // Which of these has a candidate already sat, and is a window open?
      //
      // ONE query for the whole list rather than one per question — a bank of
      // 300 questions would otherwise be 300 containment checks to draw a
      // screen. Both sub-queries are bounded by this bank's own exams.
      const [sat, openExams] = canEdit
        ? await Promise.all([
            tx.$queryRaw`
              SELECT DISTINCT jsonb_array_elements_text(s."questionIds") AS id
                FROM "cbt_sitting" s JOIN "cbt_exam" e ON e.id = s."examId"
               WHERE e."bankId" = ${bankId}::uuid AND s."schoolId" = ${p.schoolId}::uuid
            ` as Promise<Array<{ id: string }>>,
            tx.$queryRaw`
              SELECT count(*) AS n FROM "cbt_exam" e
               WHERE e."bankId" = ${bankId}::uuid AND e."schoolId" = ${p.schoolId}::uuid
                 AND e.status <> 'DRAFT' AND e."startAt" <= now() AND e."endAt" >= now()
            ` as Promise<Array<{ n: bigint }>>,
          ])
        : [[] as Array<{ id: string }>, [{ n: BigInt(0) }]];
      const satIds = new Set(sat.map((r) => r.id));
      await this.log(tx, p, "cbt.bank.questions_read", bankId, { count: rows.length, withAnswers: canEdit });
      return {
        bankId: bank.id,
        bankName: bank.name,
        subject: bank.subject,
        canEdit,
        examOpen: Number(openExams[0]?.n ?? 0) > 0,
        questions: rows.map((q) => ({
          id: q.id,
          prompt: q.prompt,
          choices: q.choices as unknown as string[],
          // SECURITY: the key is withheld from read-only reviewers.
          answerIndex: canEdit ? q.answerIndex : null,
          type: q.type,
          level: q.level,
          topic: q.topic,
          maxMarks: q.maxMarks,
          // SECURITY: the mark scheme is MARKER-ONLY, withheld exactly like the
          // answer key.
          markGuide: canEdit ? q.markGuide : null,
          sat: satIds.has(q.id),
        })),
      };
    });
  }

  async addQuestions(p: Principal, bankId: string, questions: QuestionInput[]): Promise<{ added: number }> {
    for (const q of questions) {
      const type = q.type ?? "OBJECTIVE";
      if (!(CBT_QUESTION_TYPES as readonly string[]).includes(type)) throw new BadRequestException("Unknown question type");
      if (type === "THEORY") {
        // A theory question has no key to check — it needs a mark ceiling instead,
        // and choices/answerIndex are meaningless.
        if (!q.prompt?.trim()) throw new BadRequestException("A theory question needs a prompt");
        const max = q.maxMarks ?? 1;
        if (!Number.isInteger(max) || max < 1 || max > 100) throw new BadRequestException("maxMarks must be 1–100");
      } else {
        if (q.choices.length < 2 || q.choices.length > 6) throw new BadRequestException("Each question needs 2–6 choices");
        if (!Number.isInteger(q.answerIndex) || q.answerIndex < 0 || q.answerIndex >= q.choices.length) {
          throw new BadRequestException("answerIndex must point at one of the choices");
        }
      }
    }
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const bank = await tx.cbtQuestionBank.findFirst({ where: { id: bankId } });
      if (!bank) throw new NotFoundException("Bank not found");
      this.assertNotAPlatformBank(bank);
      // 404-not-403: a bank outside the teacher's subjects doesn't exist to them.
      if (!(await this.canTouchBank(tx, p, bank))) throw new NotFoundException("Bank not found");
      await tx.cbtQuestion.createMany({
        data: questions.map((q) => ({
          schoolId: p.schoolId,
          bankId,
          prompt: q.prompt.trim(),
          choices: q.choices as unknown as Prisma.InputJsonValue,
          answerIndex: q.answerIndex,
          level: q.level ?? null,
          topic: q.topic?.trim() || null,
          type: q.type ?? "OBJECTIVE",
          // Objective questions are always worth 1 mark; theory carries its own.
          maxMarks: (q.type ?? "OBJECTIVE") === "THEORY" ? (q.maxMarks ?? 1) : 1,
          markGuide: (q.type ?? "OBJECTIVE") === "THEORY" ? (q.markGuide?.trim() || null) : null,
        })),
      });
      await this.log(tx, p, "cbt.bank.questions_add", bankId, { added: questions.length });
      return { added: questions.length };
    });
  }

  // ---------------------------------------------------------------------------
  // Editing and removing a question
  // ---------------------------------------------------------------------------
  // A bank was append-only: questions could be added and never corrected. A
  // teacher who typed the wrong key, or a duplicate, had no way back — so the
  // real fix was to stop using the bank. Both are now editable, under one rule.
  //
  // THE RULE: a question is fixed once a candidate has SAT it. Every sitting
  // stores the exact paper it was served (`questionIds`), so "has anyone sat
  // this" is an exact question, not a guess. Before that a question is just
  // draft material and is fully editable; after it, it is part of somebody's
  // exam record and changing it would rewrite a paper that has already been
  // answered and marked.
  //
  // Two things stay editable even then, because neither changes what a candidate
  // saw or how their answer was judged:
  //   level, topic   sampling metadata — which future papers may draw it
  //   markGuide      guidance to the human marking THEORY, refined as they mark
  //
  // AN OPEN EXAM WINDOW ALSO LOCKS THE BANK. Sampling happens when each
  // candidate starts, so during a live window a question nobody holds yet can be
  // handed out a millisecond after the check that said it was free. Refusing
  // while any exam on the bank is open closes that race without locking rows,
  // and matches what a school would expect anyway: you do not edit the paper
  // during the exam.

  /** Sittings that were served this question, and any live exam on its bank.
   *
   *  ONE query. The containment test is narrowed by bankId first, so it reads
   *  the sittings of exams on this bank rather than every sitting in the school
   *  — the difference between a few dozen rows and a whole year of them. */
  private async questionUsage(
    tx: TenantTx,
    schoolId: string,
    questionId: string,
    bankId: string,
  ): Promise<{ sittings: number; openExams: number }> {
    const rows = (await tx.$queryRaw`
      SELECT
        (SELECT count(*) FROM "cbt_sitting" s
           JOIN "cbt_exam" e ON e.id = s."examId"
          WHERE e."bankId" = ${bankId}::uuid
            AND s."schoolId" = ${schoolId}::uuid
            AND s."questionIds" @> ${JSON.stringify([questionId])}::jsonb) AS sittings,
        (SELECT count(*) FROM "cbt_exam" e
          WHERE e."bankId" = ${bankId}::uuid
            AND e."schoolId" = ${schoolId}::uuid
            AND e.status <> 'DRAFT'
            AND e."startAt" <= now() AND e."endAt" >= now()) AS "openExams"
    `) as Array<{ sittings: bigint; openExams: bigint }>;
    return { sittings: Number(rows[0]?.sittings ?? 0), openExams: Number(rows[0]?.openExams ?? 0) };
  }

  /** Correct a question. Marking-relevant fields are refused once it has been
   *  sat; metadata stays editable. */
  async updateQuestion(
    p: Principal,
    questionId: string,
    input: {
      prompt?: string;
      choices?: string[];
      answerIndex?: number;
      level?: number | null;
      topic?: string | null;
      maxMarks?: number | null;
      markGuide?: string | null;
    },
  ): Promise<{ id: string; updated: string[] }> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const q = (await tx.cbtQuestion.findFirst({ where: { id: questionId } })) as {
        id: string;
        bankId: string;
        type: string;
        choices: unknown;
        answerIndex: number;
      } | null;
      if (!q) throw new NotFoundException("Question not found");
      const bank = await tx.cbtQuestionBank.findFirst({ where: { id: q.bankId } });
      // 404-not-403: a bank outside the teacher's subjects does not exist to them.
      if (!bank || !(await this.canTouchBank(tx, p, bank))) throw new NotFoundException("Question not found");
      // A PLATFORM PAPER'S question is not the school's to edit either — the
      // same refusal, so a materialised scholarship question and one that
      // simply is not theirs read identically.
      if (bank.scholarshipProgramId) throw new NotFoundException("Question not found");
      // A PLATFORM PAPER'S question is not the school's to edit either — the
      // same refusal, so a materialised scholarship question and one that
      // simply is not theirs read identically.
      if (bank.scholarshipProgramId) throw new NotFoundException("Question not found");

      const usage = await this.questionUsage(tx, p.schoolId, questionId, q.bankId);
      const touchesThePaper =
        input.prompt !== undefined ||
        input.choices !== undefined ||
        input.answerIndex !== undefined ||
        input.maxMarks !== undefined;
      if (touchesThePaper && usage.sittings > 0) {
        throw new ConflictException(
          `${usage.sittings} candidate${usage.sittings === 1 ? " has" : "s have"} already sat this question, so its wording, options and answer are fixed — changing them now would rewrite a paper that has been answered and marked. You can still change its level, topic and mark guide, or retire it by removing it from future papers.`,
        );
      }
      if (touchesThePaper && usage.openExams > 0) {
        throw new ConflictException(
          "An exam drawing on this bank is open right now, and papers are built as each candidate starts. Wait until the window closes.",
        );
      }

      // Validate the resulting question, not just the fields that arrived: an
      // answerIndex is only meaningful against the choices it will end up with.
      const choices = (input.choices ?? (q.choices as string[])) as string[];
      const answerIndex = input.answerIndex ?? q.answerIndex;
      if (q.type !== "THEORY") {
        if (choices.length < 2 || choices.length > 6) throw new BadRequestException("A question needs 2–6 choices");
        if (!Number.isInteger(answerIndex) || answerIndex < 0 || answerIndex >= choices.length) {
          throw new BadRequestException("answerIndex must point at one of the choices");
        }
      }
      if (input.prompt !== undefined && !input.prompt.trim()) throw new BadRequestException("A question needs a prompt");
      if (input.maxMarks != null && (!Number.isInteger(input.maxMarks) || input.maxMarks < 1 || input.maxMarks > 100)) {
        throw new BadRequestException("maxMarks must be 1–100");
      }

      const data: Record<string, unknown> = {};
      if (input.prompt !== undefined) data.prompt = input.prompt.trim();
      if (input.choices !== undefined) data.choices = input.choices as unknown as Prisma.InputJsonValue;
      if (input.answerIndex !== undefined) data.answerIndex = input.answerIndex;
      if (input.level !== undefined) data.level = input.level;
      if (input.topic !== undefined) data.topic = input.topic?.trim() || null;
      // Objective questions are always worth 1; only THEORY carries its own.
      if (input.maxMarks !== undefined && q.type === "THEORY") data.maxMarks = input.maxMarks ?? 1;
      if (input.markGuide !== undefined && q.type === "THEORY") data.markGuide = input.markGuide?.trim() || null;
      if (Object.keys(data).length === 0) return { id: questionId, updated: [] };

      await tx.cbtQuestion.update({ where: { id: questionId }, data });
      // The audit says WHICH fields moved, never the new answer key — an audit
      // reader is not always someone who may see the key.
      await this.log(tx, p, "cbt.question.update", q.bankId, {
        questionId,
        fields: Object.keys(data).sort(),
        sittings: usage.sittings,
      });
      return { id: questionId, updated: Object.keys(data).sort() };
    });
  }

  /** Remove a question. Refused once it is part of somebody's sat paper. */
  async deleteQuestion(p: Principal, questionId: string): Promise<{ id: string; deleted: true }> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const q = (await tx.cbtQuestion.findFirst({ where: { id: questionId } })) as { id: string; bankId: string } | null;
      if (!q) throw new NotFoundException("Question not found");
      const bank = await tx.cbtQuestionBank.findFirst({ where: { id: q.bankId } });
      if (!bank || !(await this.canTouchBank(tx, p, bank))) throw new NotFoundException("Question not found");
      // A PLATFORM PAPER'S question is not the school's to delete either — the
      // same refusal, so a materialised scholarship question and one that
      // simply is not theirs read identically.
      if (bank.scholarshipProgramId) throw new NotFoundException("Question not found");

      const usage = await this.questionUsage(tx, p.schoolId, questionId, q.bankId);
      if (usage.sittings > 0) {
        throw new ConflictException(
          `This question is part of ${usage.sittings} paper${usage.sittings === 1 ? "" : "s"} that ${usage.sittings === 1 ? "has" : "have"} already been sat, so it cannot be deleted — the sittings reference it and their scores were computed from it. Leave it in the bank; it is only ever served to a candidate if a future paper samples it.`,
        );
      }
      if (usage.openExams > 0) {
        throw new ConflictException(
          "An exam drawing on this bank is open right now, and papers are built as each candidate starts. Wait until the window closes.",
        );
      }
      await tx.cbtQuestion.delete({ where: { id: questionId } });
      await this.log(tx, p, "cbt.question.delete", q.bankId, { questionId });
      return { id: questionId, deleted: true as const };
    });
  }

  // --- exams (staff) -----------------------------------------------------------

  async createExam(
    p: Principal,
    input: {
      bankId: string;
      title: string;
      classId?: string | null;
      /** Section A size (auto-marked). Falls back to questionCount for callers
       *  that predate sections. */
      objectiveCount?: number;
      /** Section B size (marked by hand). 0/omitted = objective-only paper. */
      theoryCount?: number;
      questionCount: number;
      durationMinutes: number;
      startAt: string;
      endAt: string;
      /** Optional per-topic paper definition; overrides questionCount. */
      blueprint?: CbtBlueprintItem[] | null;
    },
  ): Promise<CbtExamDto> {
    const startAt = new Date(input.startAt);
    const endAt = new Date(input.endAt);
    if (!(startAt < endAt)) throw new BadRequestException("endAt must be after startAt");
    if (input.durationMinutes < 5 || input.durationMinutes > 300) {
      throw new BadRequestException("durationMinutes must be 5–300");
    }
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const bank = await tx.cbtQuestionBank.findFirst({ where: { id: input.bankId } });
      if (!bank) throw new NotFoundException("Bank not found");
      this.assertNotAPlatformBank(bank);
      if (!(await this.canTouchBank(tx, p, bank))) throw new NotFoundException("Bank not found");
      if (!this.isSchoolWide(p)) {
        // SECURITY: a teacher's exam is always scoped to a class where they
        // teach the bank's subject — never school-wide.
        if (!input.classId) throw new BadRequestException("Pick one of your classes for this exam");
        const teachesClass = await tx.classSubjectTeacher.findFirst({
          where: {
            teacherId: p.userId,
            classId: input.classId,
            ...(bank.subjectId ? { subjectId: bank.subjectId } : {}),
          },
          select: { id: true },
        });
        if (!teachesClass) throw new NotFoundException("Class not found"); // 404-not-403
      } else if (input.classId) {
        const klass = await tx.class.findFirst({ where: { id: input.classId }, select: { id: true } });
        if (!klass) throw new NotFoundException("Class not found");
      }
      // LEVEL TARGETING: an exam draws only questions written for THIS class's
      // curriculum level (or tagged "any level"). That is what lets one Physics
      // bank serve SS1A/SS2A/SS3A without an SS1 pupil ever drawing an SS3
      // question — a bank/class mismatch becomes impossible rather than merely
      // discouraged.
      const level = await this.classLevel(tx, input.classId ?? null);
      // TWO SECTIONS, sized and validated INDEPENDENTLY against their own pools.
      // An objective-only paper (theoryCount 0) is the default and behaves exactly
      // as before; adding theory makes the paper's total the sum of both sections.
      const wantObjective = Math.max(0, input.objectiveCount ?? input.questionCount ?? 0);
      const wantTheory = Math.max(0, input.theoryCount ?? 0);
      if (wantObjective + wantTheory < 1) throw new BadRequestException("A paper needs at least one question");
      const [haveObjective, haveTheory] = await Promise.all([
        tx.cbtQuestion.count({ where: { ...this.poolWhere(input.bankId, level), type: "OBJECTIVE" } }),
        tx.cbtQuestion.count({ where: { ...this.poolWhere(input.bankId, level), type: "THEORY" } }),
      ]);
      if (wantObjective > 0 && haveObjective === 0) {
        throw new ConflictException(
          level === null
            ? "The bank has no objective questions yet"
            : `The bank has no objective questions for this class's level — tag questions for level ${level}, or leave their level blank to use them for any class.`,
        );
      }
      if (wantTheory > 0 && haveTheory === 0) {
        throw new ConflictException(
          level === null
            ? "The bank has no theory questions yet"
            : `The bank has no theory questions for this class's level — add theory questions tagged for level ${level}.`,
        );
      }
      // BLUEPRINT governs SECTION A's topic mix; validated against what exists so a
      // paper definition can never promise coverage the bank cannot deliver.
      const blueprint = await this.validateBlueprint(tx, input.bankId, level, input.blueprint);
      const objectiveCount = blueprint
        ? blueprint.reduce((n, b) => n + b.count, 0)
        : Math.min(wantObjective, haveObjective);
      const theoryCount = Math.min(wantTheory, haveTheory);
      const questionCount = objectiveCount + theoryCount;
      // Stamp the term so a paper marked weeks later still files under the term it
      // was SET in, not whichever term is current when the marks are recorded.
      const currentTerm = await tx.term.findFirst({ where: { isCurrent: true }, select: { id: true } });
      const exam = await tx.cbtExam.create({
        data: {
          schoolId: p.schoolId,
          bankId: input.bankId,
          title: input.title.trim(),
          classId: input.classId ?? null,
          objectiveCount,
          theoryCount,
          questionCount,
          termId: currentTerm?.id ?? null,
          ...(blueprint ? { blueprint: blueprint as unknown as Prisma.InputJsonValue } : {}),
          durationMinutes: input.durationMinutes,
          startAt,
          endAt,
          createdById: p.userId,
        },
      });
      await this.log(tx, p, "cbt.exam.create", exam.id, { title: exam.title, bankId: input.bankId });
      return this.toExamDto(tx, exam, p);
    });
  }

  /** Close a live exam early. Publishing is NOT available here — it goes
   *  through the CBT_EXAM_PUBLISH maker-checker (requestPublish below). */
  async setExamStatus(p: Principal, examId: string, status: "CLOSED"): Promise<CbtExamDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const exam = await tx.cbtExam.findFirst({ where: { id: examId } });
      if (!exam) throw new NotFoundException("Exam not found");
      this.assertNotAPlatformExam(exam);
      if (!this.isSchoolWide(p) && exam.createdById !== p.userId) {
        throw new NotFoundException("Exam not found"); // 404-not-403
      }
      const res = await tx.cbtExam.updateMany({
        where: { id: examId, status: "PUBLISHED" },
        data: { status },
      });
      if (res.count === 0) throw new ConflictException("Only a published exam can be closed");
      // CLOSED IS BINDING (finding F78). Flipping the exam row left every
      // IN_PROGRESS sitting able to keep answering — the answer paths checked
      // only the sitting and its timer — while answer release is gated on the
      // exam being CLOSED, on the assumption nobody could still be answering.
      // Every open sitting is finalized now, in the same transaction.
      const open = await tx.cbtSitting.findMany({ where: { examId, status: "IN_PROGRESS" }, select: { id: true } });
      for (const sg of open) await this.finalize(tx, p, sg.id, "EXPIRED");
      await this.log(tx, p, "cbt.exam.status", examId, { status, sittingsClosed: open.length });
      return this.toExamDto(tx, { ...exam, status }, p);
    });
  }

  /** MAKER-CHECKER publish. The author's request parks the exam
   *  PENDING_APPROVAL and raises a CBT_EXAM_PUBLISH workflow request; only a
   *  DIFFERENT workflow.review holder's approval (via the finalized reactor)
   *  flips it PUBLISHED. Rejection returns it to DRAFT. */
  async requestPublish(p: Principal, examId: string): Promise<{ pendingApproval: true; requestId: string }> {
    // Step 1 (tenant tx): validate + atomically CLAIM the draft. The status
    // filter doubles as the concurrency/idempotency guard.
    const claimed = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const exam = await tx.cbtExam.findFirst({ where: { id: examId } });
      if (!exam) throw new NotFoundException("Exam not found");
      this.assertNotAPlatformExam(exam);
      if (!this.isSchoolWide(p) && exam.createdById !== p.userId) {
        throw new NotFoundException("Exam not found"); // 404-not-403
      }
      const available = await tx.cbtQuestion.count({ where: { bankId: exam.bankId } });
      if (available === 0) throw new ConflictException("The bank has no questions yet");
      const res = await tx.cbtExam.updateMany({
        where: { id: examId, status: "DRAFT" },
        data: { status: "PENDING_APPROVAL" },
      });
      if (res.count === 0) {
        throw new ConflictException("Only a draft exam can be submitted for publication approval");
      }
      await this.log(tx, p, "cbt.exam.publish.requested", examId, { title: exam.title });
      return {
        title: exam.title,
        // The approver's one line: what they are letting candidates sit.
        summary: `${exam.questionCount} question${exam.questionCount === 1 ? "" : "s"} from a bank of ${available}, ${exam.durationMinutes} minutes`,
      };
    });

    // Step 2: raise + submit the approval request. If this fails, RELEASE the
    // claim (back to DRAFT) so the exam can't strand without a reviewer.
    try {
      const req = (await this.workflow.createRequest(p, {
        type: "CBT_EXAM_PUBLISH",
        title: `Publish CBT exam: ${claimed.title}`,
        payload: { examId, summary: claimed.summary },
      })) as { id: string };
      await this.workflow.submit(p, req.id);
      return { pendingApproval: true, requestId: req.id };
    } catch (err) {
      await this.db.runAsTenant(this.ctx(p), (tx) =>
        tx.cbtExam.updateMany({
          where: { id: examId, status: "PENDING_APPROVAL" },
          data: { status: "DRAFT" },
        }),
      );
      throw err;
    }
  }

  /** MAKER-CHECKER answer-key release. Allowed once the exam is closed (or its
   *  window has ended): the teacher's request parks it REQUESTED and raises a
   *  CBT_ANSWER_RELEASE workflow request routed to the PRINCIPAL; only that
   *  approval (via the finalized reactor) lets students see correct answers. */
  async requestAnswerRelease(p: Principal, examId: string): Promise<{ pendingApproval: true; requestId: string }> {
    const claimed = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const exam = await tx.cbtExam.findFirst({ where: { id: examId } });
      if (!exam) throw new NotFoundException("Exam not found");
      this.assertNotAPlatformExam(exam);
      if (!this.isSchoolWide(p) && exam.createdById !== p.userId) {
        throw new NotFoundException("Exam not found"); // 404-not-403
      }
      if (exam.status !== "CLOSED" && exam.endAt > new Date()) {
        throw new ConflictException("Close the exam (or wait for its window to end) before releasing answers");
      }
      // Nobody may still be answering when the key is requested (F78): close
      // the overdue sittings first, then refuse if any candidate is still in.
      await this.expireOverdueSittings(tx, p, exam);
      const stillIn = await tx.cbtSitting.count({ where: { examId, status: "IN_PROGRESS" } });
      if (stillIn > 0) {
        throw new ConflictException(`${stillIn} candidate(s) are still sitting this exam — close it before releasing answers`);
      }
      const res = await tx.cbtExam.updateMany({
        where: { id: examId, answerRelease: "HIDDEN" },
        data: { answerRelease: "REQUESTED" },
      });
      if (res.count === 0) {
        throw new ConflictException("Answer release is already requested or approved");
      }
      await this.log(tx, p, "cbt.exam.answers.release_requested", examId, { title: exam.title });
      return { title: exam.title };
    });

    try {
      const req = (await this.workflow.createRequest(p, {
        type: "CBT_ANSWER_RELEASE",
        title: `Release CBT answers: ${claimed.title}`,
        payload: { examId },
        stages: CBT_ANSWER_RELEASE_CHAIN,
      })) as { id: string };
      await this.workflow.submit(p, req.id);
      return { pendingApproval: true, requestId: req.id };
    } catch (err) {
      await this.db.runAsTenant(this.ctx(p), (tx) =>
        tx.cbtExam.updateMany({
          where: { id: examId, answerRelease: "REQUESTED" },
          data: { answerRelease: "HIDDEN" },
        }),
      );
      throw err;
    }
  }

  /**
   * Staff see every exam; students see PUBLISHED exams open to them.
   *
   * PAGED AND COUNTED for staff. The list was 100 newest with no count and no
   * search — and an exam ROW is the only route to that exam's results, paper,
   * answer key and grade recording, so at five years (~1,350 papers on a
   * secondary) 1,250 exams and everything hanging off them were unreachable at
   * any URL. `q` searches titles in SQL; filtering the fetched page in the
   * browser could only ever see the rows that survived the cap.
   *
   * The STUDENT branch is deliberately unpaged: it is bounded by a real
   * predicate (PUBLISHED, window-live, class-open), not by an arbitrary cap, so
   * it is live work rather than a record. Its controller unwraps `items` and
   * its wire shape is unchanged.
   */
  async listExams(
    p: Principal,
    staff: boolean,
    status?: string,
    /** `from`/`to`: only exams that OPEN inside this window — the calendar's
     *  month. Narrows both branches in the query; the scoping is unchanged. */
    opts: { page?: number; q?: string; from?: Date; to?: Date } = {},
  ): Promise<CbtExamPageDto> {
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    const q = opts.q?.trim() || undefined;
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      let exams;
      let total: number;
      if (staff) {
        // `status` narrows in the QUERY. The exams page only ever offers DRAFT exams
        // for attaching to a sitting (they publish via schedule approval), and it
        // used to fetch all 100 and discard most of them in the browser.
        // A SCHOLARSHIP exam is not one of the school's own. It is
        // materialised in their tenant so sittings stay RLS-scoped, and it
        // appeared in their console alongside exams they actually set —
        // which is how its answer key came to be one click away.
        // A teacher who is not school-wide lists the exams whose BANK they may
        // touch — the rule every per-exam staff door applies (finding F15). The
        // console used to hand every teacher every exam's id, and with it a
        // Results button that, rightly, now answers 404.
        const bankScope = this.isSchoolWide(p)
          ? {}
          : { bank: { OR: [{ createdById: p.userId }, { subjectId: { in: [...(await this.taughtSubjectIds(tx, p))] } }] } };
        const where = {
          ...(status ? { status } : {}),
          scholarshipProgramId: null,
          ...bankScope,
          ...(opts.from && opts.to ? { startAt: { gte: opts.from, lt: opts.to } } : {}),
          ...(q ? { title: { contains: likeLiteral(q), mode: "insensitive" as const } } : {}),
        };
        [exams, total] = await Promise.all([
          tx.cbtExam.findMany({
            where,
            // `id` is the tiebreaker: a term's papers are set in one sitting and
            // share a startAt, and offset paging over a partial order silently
            // skips and repeats rows.
            orderBy: [{ startAt: "desc" }, { id: "desc" }],
            take: EXAM_PAGE_SIZE,
            skip: (page - 1) * EXAM_PAGE_SIZE,
          }),
          tx.cbtExam.count({ where }),
        ]);
      } else {
        // Student view: published, current-or-upcoming, and class-open to them.
        const myClasses = await tx.enrollment.findMany({
          where: { studentId: p.userId },
          select: { classId: true },
        });
        const classIds = myClasses.map((e) => e.classId);
        exams = await tx.cbtExam.findMany({
          where: {
            status: "PUBLISHED",
            // Live-or-upcoming by default; the calendar asks for a month instead.
            ...(opts.from && opts.to ? { startAt: { gte: opts.from, lt: opts.to } } : { endAt: { gte: new Date() } }),
            OR: [{ classId: null }, { classId: { in: classIds } }],
          },
          orderBy: { startAt: "asc" },
          take: 50,
        });
        // SECURITY: a scholarship-bound exam is visible ONLY to a student holding
        // a QUALIFIED application for that program — never the general cohort.
        exams = await this.filterScholarshipExams(tx, p, exams);
        // Bounded by the predicate above, so the count IS the list.
        total = exams.length;
      }
      const items = await this.toExamDtos(tx, exams, p);
      return { items, total, shown: items.length, page, pageSize: EXAM_PAGE_SIZE };
    });
  }

  // --- sittings (students) ------------------------------------------------------

  /**
   * A SCHOLARSHIP exam is the PLATFORM's paper, not the school's.
   *
   * `announceExam` materialises it INSIDE each candidate's tenant, which is
   * right — it keeps every sitting RLS-scoped to the pupil's own school. What
   * was wrong is that it then looked like one of that school's own exams:
   * measured live, the PRINCIPAL and the SCHOOL ADMIN of a candidate's school
   * could download `answer-key.pdf` for it and get 200, BEFORE their pupil sat
   * it. Every school with a candidate holds its own copy of the row, so every
   * one of them could — which defeats a cross-school competition entirely.
   *
   * A teacher happened to be refused, and only by luck: bank access is decided
   * by SUBJECT, and the demo teacher does not teach the one the programme
   * named. That is not a control.
   *
   * So the school administers nothing about it: no paper, no key, no status
   * change, no publish or answer-release request, no re-marking. What a school
   * legitimately keeps is its own pupils' RESULTS, which are theirs to see and
   * which the platform publishes anyway.
   *
   * The platform owner reads the paper through the scholarship's own route
   * (`GET /scholarships/programs/:id/questions`), which is `scholarship.admin`.
   */
  private assertNotAPlatformExam(exam: { scholarshipProgramId: string | null }): void {
    // 404, not 403: the school can SEE that a scholarship exam exists for its
    // pupils, so the refusal says only that this is not theirs to administer.
    if (exam.scholarshipProgramId) {
      throw new NotFoundException("Exam not found");
    }
  }

  /**
   * The BANK half of the same rule.
   *
   * A scholarship paper is materialised as a question bank INSIDE each
   * candidate's own school — which is what keeps every sitting RLS-scoped — and
   * the bank then looked like one of that school's own. `assertNotAPlatformExam`
   * closed the exam's doors and this one was left open, so the school's bank
   * list showed the paper and `GET /cbt/banks/:id/questions` returned it WITH
   * `answerIndex`. Measured live: the candidate's own principal and school_admin
   * read the answer key to a cross-school competition before their pupil sat it.
   *
   * ONE GUARD, ON EVERY DOOR — the same sentence the exam fix records, and the
   * reason this is an assert rather than a clause inside `canTouchBank`: the
   * questions read admits a `cbt.review` holder WITHOUT consulting that
   * predicate, so a rule written there would have missed the very path the leak
   * came through.
   *
   * 404, not 403: the school can see that its pupils have a scholarship exam, so
   * the refusal says only that this is not theirs to administer.
   */
  private assertNotAPlatformBank(bank: { scholarshipProgramId: string | null }): void {
    if (bank.scholarshipProgramId) throw new NotFoundException("Bank not found");
  }

  /** A scholarship-bound exam requires a QUALIFIED application for that program;
   *  keeps ordinary exams untouched. Returns only the exams the student may see. */
  private async filterScholarshipExams<T extends { scholarshipProgramId: string | null }>(
    tx: TenantTx,
    p: Principal,
    exams: T[],
  ): Promise<T[]> {
    const programIds = [...new Set(exams.map((e) => e.scholarshipProgramId).filter((v): v is string => !!v))];
    if (programIds.length === 0) return exams;
    const qualified = await tx.scholarshipApplication.findMany({
      where: { studentId: p.userId, programId: { in: programIds }, status: "QUALIFIED" },
      select: { programId: true },
    });
    const allowed = new Set(qualified.map((a: { programId: string }) => a.programId));
    return exams.filter((e) => !e.scholarshipProgramId || allowed.has(e.scholarshipProgramId));
  }

  /** Start (or resume) the caller's sitting. Samples the questions server-side. */
  async startSitting(p: Principal, examId: string): Promise<CbtSittingViewDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const exam = await tx.cbtExam.findFirst({ where: { id: examId } });
      if (!exam || exam.status !== "PUBLISHED") throw new NotFoundException("Exam not found");
      // RELEASE GATE: an approved exam is only sittable once RELEASED. Standalone
      // exams auto-release on publish; a scheduled exam waits for its day-of
      // release by a principal / head teacher / school admin.
      if (!exam.releasedAt) throw new ConflictException("The exam has not been released yet — wait for your invigilator to open it");
      // 404-not-403: a scholarship exam is invisible unless the student qualified.
      if (exam.scholarshipProgramId) {
        const qualified = await tx.scholarshipApplication.findFirst({
          where: { studentId: p.userId, programId: exam.scholarshipProgramId, status: "QUALIFIED" },
          select: { id: true },
        });
        if (!qualified) throw new NotFoundException("Exam not found");
      }
      const now = new Date();
      if (now < exam.startAt) throw new ConflictException("The exam has not opened yet");
      if (now > exam.endAt) throw new ConflictException("The exam window has closed");
      if (exam.classId) {
        const enrolled = await tx.enrollment.findFirst({ where: { status: "ACTIVE", classId: exam.classId, studentId: p.userId } });
        if (!enrolled) throw new NotFoundException("Exam not found"); // 404-not-403
      }

      let sitting = await tx.cbtSitting.findFirst({ where: { examId, studentId: p.userId } });
      if (!sitting) {
        // Server-side sample. The order is FIXED for the sitting so refreshes
        // can't fish for new questions.
        //
        // Two things narrow the pool before anything is drawn:
        //   LEVEL — only questions for this class's curriculum level (or tagged
        //     "any level"), so one shared bank can serve SS1A/SS2A/SS3A and an SS1
        //     pupil never receives an SS3 question;
        //   TYPE  — Section A is drawn from OBJECTIVE and Section B from THEORY,
        //     each independently, and concatenated in that order so the paper reads
        //     as two sections rather than an interleaved mix.
        const level = await this.classLevel(tx, exam.classId ?? null);
        const blueprint = Array.isArray(exam.blueprint) ? (exam.blueprint as unknown as CbtBlueprintItem[]) : null;
        const pick = (arr: string[], n: number) => {
          for (let i = arr.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [arr[i], arr[j]] = [arr[j]!, arr[i]!];
          }
          return arr.slice(0, n);
        };
        const drawFrom = async (type: "OBJECTIVE" | "THEORY", n: number, topic?: string) => {
          if (n <= 0) return [];
          const rows = await tx.cbtQuestion.findMany({
            where: { ...this.poolWhere(exam.bankId, level, topic), type },
            select: { id: true },
          });
          const ids = rows.map((q) => q.id);
          return exam.shuffle ? pick(ids, n) : ids.sort().slice(0, n);
        };
        // SECTION A — objective. A blueprint governs its topic mix.
        let sectionA: string[] = [];
        if (blueprint) {
          for (const line of blueprint) sectionA.push(...(await drawFrom("OBJECTIVE", line.count, line.topic)));
          if (exam.shuffle) sectionA = pick(sectionA, sectionA.length);
          else sectionA.sort();
        } else {
          const wantA = exam.objectiveCount > 0 ? exam.objectiveCount : exam.questionCount - exam.theoryCount;
          sectionA = await drawFrom("OBJECTIVE", wantA);
        }
        // SECTION B — theory (empty for an objective-only paper).
        const sectionB = await drawFrom("THEORY", exam.theoryCount);
        const sampled = [...sectionA, ...sectionB];
        try {
          sitting = await tx.cbtSitting.create({
            data: {
              id: randomUUID(),
              schoolId: p.schoolId,
              examId,
              studentId: p.userId,
              questionIds: sampled as unknown as Prisma.InputJsonValue,
            },
          });
          await this.log(tx, p, "cbt.sitting.start", sitting.id, { examId });
        } catch (e) {
          // ONE SITTING PER PUPIL is a DATABASE rule — `@@unique([examId,
          // studentId])`, and the index really is there — so the read above
          // cannot enforce it: two clicks both find nothing and both insert.
          // The ballot is safe; what was not safe was the ANSWER a pupil got.
          // An unhandled P2002 falls through the global filter (which only
          // translates malformed UUIDs) and reaches the client as a 500 — at
          // the exact moment thirty pupils press Start on the same wifi, and
          // the one moment an invigilator can least afford a server error.
          //
          // Not a 409 either: the pupil asked to sit their exam, and the right
          // answer is their sitting. The other request created it a millisecond
          // ago, so read it back and carry on.
          if (!(e instanceof Prisma.PrismaClientKnownRequestError) || e.code !== "P2002") throw e;
          sitting = await tx.cbtSitting.findFirst({ where: { examId, studentId: p.userId } });
          if (!sitting) throw e;
        }
      }
      return this.sittingView(tx, exam, sitting, p);
    });
  }

  /** Save one answer (upsert). Refused after time is up — the clock is server law. */
  async answer(p: Principal, sittingId: string, questionId: string, choiceIndex: number): Promise<{ ok: true }> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const sitting = await tx.cbtSitting.findFirst({ where: { id: sittingId, studentId: p.userId } });
      if (!sitting) throw new NotFoundException("Sitting not found");
      if (sitting.status !== "IN_PROGRESS") throw new ConflictException("This sitting is finished");
      const exam = await tx.cbtExam.findFirst({ where: { id: sitting.examId } });
      if (!exam) throw new NotFoundException("Sitting not found");
      // A CLOSED exam takes no more answers, whatever this sitting's own timer
      // says (finding F78).
      if (exam.status !== "PUBLISHED") throw new ConflictException("This exam has been closed");
      if (this.timeUp(sitting.startedAt, exam, new Date())) {
        await this.finalize(tx, p, sitting.id, "EXPIRED");
        throw new ConflictException("Time is up — the sitting has been submitted automatically");
      }
      const order = sitting.questionIds as unknown as string[];
      if (!order.includes(questionId)) throw new BadRequestException("Not one of your questions");
      const answers = { ...((sitting.answers as Record<string, number> | null) ?? {}), [questionId]: choiceIndex };
      // WHEN it was given — so an answer that reaches the school later from a
      // device that was offline never overwrites this one (syncAnswers).
      const answerTimes = { ...((sitting.answerTimes as Record<string, string> | null) ?? {}), [questionId]: new Date().toISOString() };
      await tx.cbtSitting.update({
        where: { id: sitting.id },
        data: { answers: answers as unknown as Prisma.InputJsonValue, answerTimes: answerTimes as Prisma.InputJsonValue },
      });
      return { ok: true as const };
    });
  }

  /**
   * ANSWERS GIVEN WITHOUT A CONNECTION, reaching the school later.
   *
   * The exam room saves each answer on the device first (with WHEN it was
   * given) and sends it when it can. A connection that drops at minute 30 of a
   * 60-minute paper used to cost the pupil everything after minute 30: every
   * later save failed, and the first read after the deadline closed the sitting
   * with them missing. Rules, each one a way this could be wrong:
   *   - THE CLOCK IS STILL SERVER LAW for what counts: an answer is taken only
   *     if it was GIVEN by the deadline (+ the shared submit grace). One given
   *     after time ended is refused and COUNTED, never silently kept.
   *   - The batch must ARRIVE within OFFLINE_EXAM_SYNC_WINDOW_MS of the end —
   *     long enough for a power cut, short enough that a paper is not open for
   *     days. Later than that, a teacher decides.
   *   - A newer answer already held wins (answerTimes), so a device that was
   *     offline cannot overwrite one the pupil gave later elsewhere.
   *   - A theory answer a teacher has ALREADY MARKED is not changed under them.
   *   - A paper the pupil SUBMITTED takes nothing more. One the clock closed
   *     (EXPIRED) takes what was given in time, and is RE-SCORED.
   *   - Answers that arrive after time ended are RECORDED on the sitting
   *     (lateSyncAt / lateSyncAnswers) and shown to staff with the result — a
   *     device clock can be wrong or altered, so a person should see it. A FACT
   *     about the paper, never a penalty (Golden Rule #8).
   * The answer key never travels to the device; marking stays here.
   */
  async syncAnswers(
    p: Principal,
    sittingId: string,
    input: { answers: CbtSyncAnswerInput[]; submit?: boolean },
  ): Promise<CbtSyncResultDto> {
    for (const a of input.answers) {
      if (typeof a.text === "string" && a.text.length > CBT_THEORY_ANSWER_MAX) {
        throw new BadRequestException(`An answer may be at most ${CBT_THEORY_ANSWER_MAX} characters`);
      }
    }
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const sitting = await tx.cbtSitting.findFirst({ where: { id: sittingId, studentId: p.userId } });
      if (!sitting) throw new NotFoundException("Sitting not found");
      const exam = await tx.cbtExam.findFirst({ where: { id: sitting.examId } });
      if (!exam) throw new NotFoundException("Sitting not found");
      if (sitting.status === "SUBMITTED") {
        throw new ConflictException("You submitted this paper, so answers given after that were not added.");
      }
      if (exam.status !== "PUBLISHED") throw new ConflictException("This exam has been closed");
      const now = Date.now();
      const deadline = Math.min(sitting.startedAt.getTime() + exam.durationMinutes * 60_000, exam.endAt.getTime());
      if (now > deadline + OFFLINE_EXAM_SYNC_WINDOW_MS) {
        throw new ConflictException(
          `These answers reached the school more than ${OFFLINE_EXAM_SYNC_WINDOW_MS / 3_600_000} hours after the exam ended, so they could not be added automatically. Show this screen to your teacher.`,
        );
      }

      const order = new Set(sitting.questionIds as unknown as string[]);
      const ids = [...new Set(input.answers.map((a) => a.questionId))].filter((id) => order.has(id));
      const types = new Map(
        (await tx.cbtQuestion.findMany({ where: { id: { in: ids } }, select: { id: true, type: true } })).map((q) => [q.id, q.type]),
      );
      const marked = new Set(
        (
          await tx.cbtTheoryAnswer.findMany({
            where: { sittingId: sitting.id, marksAwarded: { not: null } },
            select: { questionId: true },
          })
        ).map((r) => r.questionId),
      );
      const answers = { ...((sitting.answers as Record<string, number | null> | null) ?? {}) };
      const times = { ...((sitting.answerTimes as Record<string, string> | null) ?? {}) };
      const out = { applied: 0, givenAfterTime: 0, olderThanHeld: 0, alreadyMarked: 0 };

      const sorted = [...input.answers].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      for (const a of sorted) {
        if (!order.has(a.questionId)) throw new BadRequestException("Not one of your questions");
        const at = Date.parse(a.at);
        if (Number.isNaN(at)) throw new BadRequestException("Each answer needs the time it was given");
        // Given before the paper existed, or after time ended: not an answer to this sitting.
        if (at < sitting.startedAt.getTime() - 60_000 || at > deadline + SUBMIT_GRACE_MS) {
          out.givenAfterTime++;
          continue;
        }
        const held = times[a.questionId] ? Date.parse(times[a.questionId]!) : -Infinity;
        if (held >= at) {
          out.olderThanHeld++;
          continue;
        }
        if (types.get(a.questionId) === "THEORY") {
          if (marked.has(a.questionId)) {
            out.alreadyMarked++;
            continue;
          }
          const text = a.text ?? "";
          await tx.cbtTheoryAnswer.upsert({
            where: { sittingId_questionId: { sittingId: sitting.id, questionId: a.questionId } },
            update: { text },
            create: { schoolId: p.schoolId, examId: sitting.examId, sittingId: sitting.id, questionId: a.questionId, studentId: p.userId, text },
          });
        } else {
          if (a.choiceIndex === null || a.choiceIndex === undefined) delete answers[a.questionId];
          else answers[a.questionId] = a.choiceIndex;
        }
        times[a.questionId] = new Date(at).toISOString();
        out.applied++;
      }

      const late = now > deadline + SUBMIT_GRACE_MS && out.applied > 0;
      const lateByMinutes = late ? Math.ceil((now - deadline) / 60_000) : null;
      await tx.cbtSitting.update({
        where: { id: sitting.id },
        data: {
          answers: answers as unknown as Prisma.InputJsonValue,
          answerTimes: times as Prisma.InputJsonValue,
          ...(late ? { lateSyncAt: new Date(now), lateSyncAnswers: (sitting.lateSyncAnswers ?? 0) + out.applied } : {}),
        },
      });

      if (sitting.status === "EXPIRED" && out.applied > 0) {
        // Closed by the clock while the pupil was offline: what they gave in
        // time now counts, so the score is recomputed by the SAME rule.
        const { score, total } = await this.scoreOf(tx, { questionIds: sitting.questionIds, answers });
        await tx.cbtSitting.update({ where: { id: sitting.id }, data: { score, total } });
      } else if (sitting.status === "IN_PROGRESS" && (input.submit || this.timeUp(sitting.startedAt, exam, new Date(now)))) {
        await this.finalize(tx, p, sitting.id, input.submit && now <= deadline + SUBMIT_GRACE_MS ? "SUBMITTED" : "EXPIRED");
      }
      await this.log(tx, p, "cbt.sitting.sync", sitting.id, { ...out, lateByMinutes, submit: Boolean(input.submit) });

      const fresh = await tx.cbtSitting.findFirst({ where: { id: sitting.id } });
      return { ...out, lateByMinutes, sitting: await this.sittingView(tx, exam, fresh!, p) };
    });
  }

  /** Submit and auto-mark. Idempotent: a finished sitting returns its view. */
  async submit(p: Principal, sittingId: string): Promise<CbtSittingViewDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const sitting = await tx.cbtSitting.findFirst({ where: { id: sittingId, studentId: p.userId } });
      if (!sitting) throw new NotFoundException("Sitting not found");
      const exam = await tx.cbtExam.findFirst({ where: { id: sitting.examId } });
      if (!exam) throw new NotFoundException("Sitting not found");
      if (sitting.status === "IN_PROGRESS") {
        const expired = this.timeUp(sitting.startedAt, exam, new Date());
        await this.finalize(tx, p, sitting.id, expired ? "EXPIRED" : "SUBMITTED");
      }
      const fresh = await tx.cbtSitting.findFirst({ where: { id: sitting.id } });
      return this.sittingView(tx, exam, fresh!, p);
    });
  }

  /** The caller's own sitting view (resume screen / results). */
  async getSitting(p: Principal, sittingId: string): Promise<CbtSittingViewDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const sitting = await tx.cbtSitting.findFirst({ where: { id: sittingId, studentId: p.userId } });
      if (!sitting) throw new NotFoundException("Sitting not found");
      const exam = await tx.cbtExam.findFirst({ where: { id: sitting.examId } });
      if (!exam) throw new NotFoundException("Sitting not found");
      // Auto-expire on read so an abandoned tab still finalizes.
      if (sitting.status === "IN_PROGRESS" && this.timeUp(sitting.startedAt, exam, new Date())) {
        await this.finalize(tx, p, sitting.id, "EXPIRED");
        const fresh = await tx.cbtSitting.findFirst({ where: { id: sitting.id } });
        return this.sittingView(tx, exam, fresh!, p);
      }
      return this.sittingView(tx, exam, sitting, p);
    });
  }

  /**
   * Draw a paper from a bank, exactly as a live sitting does.
   *
   * Extracted so the PRINTED paper and the ON-SCREEN paper come from one rule.
   * Two copies of a sampling algorithm is how an offline sitting ends up asking
   * different questions from the online one, which nobody would notice until a
   * candidate disputed a mark.
   *
   * `deterministic` forces the un-shuffled draw. A printed paper needs a fixed
   * set of questions on the page; when the exam shuffles, that set is ONE
   * variant and the document says so rather than implying every candidate got
   * this sheet.
   */
  private async drawPaper(
    tx: TenantTx,
    exam: { id: string; bankId: string; classId: string | null; shuffle: boolean; blueprint: unknown; objectiveCount: number; theoryCount: number; questionCount: number },
    opts: { deterministic?: boolean } = {},
  ): Promise<string[]> {
    const level = await this.classLevel(tx, exam.classId ?? null);
    const blueprint = Array.isArray(exam.blueprint) ? (exam.blueprint as unknown as CbtBlueprintItem[]) : null;
    const shuffle = opts.deterministic ? false : exam.shuffle;
    const pick = (arr: string[], n: number) => {
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j]!, arr[i]!];
      }
      return arr.slice(0, n);
    };
    const drawFrom = async (type: "OBJECTIVE" | "THEORY", n: number, topic?: string) => {
      if (n <= 0) return [];
      const rows = await tx.cbtQuestion.findMany({
        where: { ...this.poolWhere(exam.bankId, level, topic), type },
        select: { id: true },
      });
      const ids = rows.map((q) => q.id);
      return shuffle ? pick(ids, n) : ids.sort().slice(0, n);
    };
    let sectionA: string[] = [];
    if (blueprint) {
      for (const line of blueprint) sectionA.push(...(await drawFrom("OBJECTIVE", line.count, line.topic)));
      if (shuffle) sectionA = pick(sectionA, sectionA.length);
      else sectionA.sort();
    } else {
      const wantA = exam.objectiveCount > 0 ? exam.objectiveCount : exam.questionCount - exam.theoryCount;
      sectionA = await drawFrom("OBJECTIVE", wantA);
    }
    const sectionB = await drawFrom("THEORY", exam.theoryCount);
    return [...sectionA, ...sectionB];
  }

  /**
   * A PRINTABLE paper — for an offline sitting, moderation, or a paper archive.
   *
   * TWO DOCUMENTS, and the split is the security property, not a convenience:
   *
   *   withAnswers = false  QUESTION PAPER. Anyone who may see the bank may
   *     print it, including a cbt.review head teacher who never holds the key.
   *   withAnswers = true   ANSWER KEY. EDITORS ONLY — the author, a teacher of
   *     the bank's subject, or school-wide staff. A reviewer asking for it gets
   *     404, the same answer they get for a bank outside their scope.
   *
   * Both are audited. A question key leaving the building on paper is exam
   * integrity material, and the audit trail is what makes a leak investigable.
   *
   * ON SHUFFLED EXAMS: when the exam shuffles, every candidate receives a
   * DIFFERENT sample, so there is no single paper to print. The document is
   * generated from the deterministic draw and says so on the page — printing a
   * sheet that implies "this is what they all sat" would be worse than not
   * printing one.
   */
  async examPaperPdf(
    p: Principal,
    examId: string,
    withAnswers: boolean,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const data = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const exam = await tx.cbtExam.findFirst({ where: { id: examId } });
      if (!exam) throw new NotFoundException("Exam not found");
      // NOT THE SCHOOL'S PAPER. A scholarship exam is the platform's, and its
      // key must not be printable by the leadership of a competing school.
      this.assertNotAPlatformExam(exam);
      const bank = await tx.cbtQuestionBank.findFirst({ where: { id: exam.bankId } });
      if (!bank) throw new NotFoundException("Exam not found");

      const isEditor =
        p.permissions.includes(CBT_PERMISSIONS.CBT_MANAGE) && (await this.canTouchBank(tx, p, bank));
      const isReviewer = p.permissions.includes(CBT_PERMISSIONS.CBT_REVIEW);
      if (!isEditor && !isReviewer) throw new NotFoundException("Exam not found");
      // The key is the thing being protected: a reviewer may print the paper,
      // never the answers. 404 rather than 403 HERE, so it never confirms that
      // this particular exam's key exists — a caller with no cbt.manage at all
      // is already stopped by the guard with the platform's usual 403.
      if (withAnswers && !isEditor) throw new NotFoundException("Exam not found");

      const ids = await this.drawPaper(tx, exam as never, { deterministic: true });
      const questions = ids.length
        ? await tx.cbtQuestion.findMany({
            where: { id: { in: ids } },
            select: { id: true, prompt: true, choices: true, answerIndex: true, type: true, maxMarks: true },
          })
        : [];
      const byId = new Map(questions.map((q) => [q.id, q]));
      const school = await tx.school.findFirst({ where: { id: p.schoolId }, select: { name: true } });
      const subject = bank.subjectId
        ? await tx.subject.findFirst({ where: { id: bank.subjectId }, select: { name: true } })
        : null;
      const klass = exam.classId
        ? await tx.class.findFirst({ where: { id: exam.classId }, select: { name: true } })
        : null;

      await this.log(tx, p, withAnswers ? "cbt.exam.answer_key_print" : "cbt.exam.paper_print", examId, {
        questions: ids.length,
        withAnswers,
      });

      return {
        exam,
        bankName: bank.name,
        schoolName: school?.name ?? "",
        subjectName: subject?.name ?? null,
        className: klass?.name ?? null,
        ordered: ids.map((id) => byId.get(id)).filter((q): q is NonNullable<typeof q> => Boolean(q)),
      };
    });

    // Outside the transaction: object storage is a network call and a PDF must
    // not hold a DB transaction open across one.
    const logo = (await this.branding?.getLogoBytes(p.schoolId).catch(() => null)) ?? null;
    const buffer = await renderPaperPdf(data as never, withAnswers, logo);
    const kind = withAnswers ? "answer-key" : "question-paper";
    const safe = data.exam.title.replace(/[^a-z0-9]+/gi, "-").toLowerCase().slice(0, 40);
    return { buffer, filename: `${kind}-${safe}.pdf` };
  }

  /** Render the paper. Deliberately plain: this is a document an invigilator
   *  photocopies, so it must survive a monochrome printer and a stapler. */
  /** Staff: per-exam results table (names + scores; no answer sheets here). */
  async examResults(p: Principal, examId: string): Promise<CbtExamResultsDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const exam = await tx.cbtExam.findFirst({ where: { id: examId } });
      if (!exam) throw new NotFoundException("Exam not found");
      // THE SAME DOOR AS EVERY SIBLING (finding F15): markingProgress,
      // examIntegrity, recordExamGrades and the paper PDF all ask whether the
      // caller may touch this exam's bank; this one asked only for cbt.manage,
      // which every teacher holds — so any teacher read every exam's candidate
      // names and scores. 404, the same answer as an exam that does not exist.
      const bank = await tx.cbtQuestionBank.findFirst({ where: { id: exam.bankId } });
      if (!bank || !(await this.canTouchBank(tx, p, bank))) throw new NotFoundException("Exam not found");
      // ORDER BY SUBMISSION, NOT BY SCORE, WHILE ANYTHING IS UNMARKED.
      //
      // A table sorted by score is a ranking, and a ranking built on half-marked
      // scripts actively inverts: the candidates strongest on theory sit at the
      // bottom until Section B is marked. Ordering by submission time says
      // nothing untrue, and the ranking returns the moment marking completes.
      // Before counting anything: close the sittings whose time is up, so the
      // page reports what IS rather than what was left open.
      await this.expireOverdueSittings(tx, p, exam);
      // EVERY theory row, not only the unmarked ones: the awarded marks are part
      // of what each script scored, and reading only the nulls is what left this
      // table showing the objective part as though it were the total.
      const theoryRows = await tx.cbtTheoryAnswer.findMany({
        where: { examId },
        select: { sittingId: true, marksAwarded: true },
      });
      const provisionalSittings = new Set(
        theoryRows.filter((t) => t.marksAwarded === null).map((t) => t.sittingId),
      );
      const theoryBySitting = new Map<string, number>();
      for (const t of theoryRows) {
        theoryBySitting.set(t.sittingId, (theoryBySitting.get(t.sittingId) ?? 0) + (t.marksAwarded ?? 0));
      }
      const sittings = await tx.cbtSitting.findMany({
        where: { examId },
        orderBy: { submittedAt: "asc" },
      });
      const students = await tx.user.findMany({
        where: { id: { in: sittings.map((s) => s.studentId) } },
        select: { id: true, name: true },
      });
      const nameOf = new Map(students.map((s) => [s.id, s.name]));
      await this.log(tx, p, "cbt.exam.results_read", examId, { sittings: sittings.length });
      const rows = sittings.map((s) => ({
        provisional: provisionalSittings.has(s.id),
        sittingId: s.id,
        studentId: s.studentId,
        studentName: nameOf.get(s.studentId) ?? "Student",
        status: s.status,
        // The TRUE score. This used to be the stored objective part, so a table
        // sorted by it ranked candidates strongest on theory LAST — the precise
        // inversion the note above says ordering by submission time avoids while
        // marking is in progress. Avoiding it during, and then producing it
        // after, is worse than never claiming a ranking at all.
        score: scriptScore(s.score, theoryBySitting.get(s.id) ?? 0),
        total: s.total,
        startedAt: s.startedAt,
        submittedAt: s.submittedAt,
        lateSync: s.lateSyncAt ? { at: s.lateSyncAt, answers: s.lateSyncAnswers ?? 0 } : null,
      }));
      // Sorted HERE, not in SQL: the theory marks live in another table, so the
      // database cannot order by what a script actually scored.
      if (provisionalSittings.size === 0) rows.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
      return {
        exam: await this.toExamDto(tx, exam, p),
        provisional: provisionalSittings.size > 0,
        rows,
      };
    });
  }

  // --- theory: candidate answers + human marking --------------------------------

  /**
   * Save a candidate's THEORY answer. Upserts ONE row keyed on
   * (sittingId, questionId) — deliberately not a field inside the sitting's
   * `answers` JSON, which would rewrite every other essay on each autosave and
   * make "all answers to Q3" unqueryable.
   */
  async answerTheory(p: Principal, sittingId: string, questionId: string, text: string): Promise<{ ok: true }> {
    if (typeof text !== "string") throw new BadRequestException("Answer must be text");
    if (text.length > CBT_THEORY_ANSWER_MAX) {
      throw new BadRequestException(`An answer may be at most ${CBT_THEORY_ANSWER_MAX} characters`);
    }
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const sitting = await tx.cbtSitting.findFirst({ where: { id: sittingId, studentId: p.userId } });
      if (!sitting) throw new NotFoundException("Sitting not found");
      if (sitting.status !== "IN_PROGRESS") throw new ConflictException("This sitting is finished");
      const exam = await tx.cbtExam.findFirst({ where: { id: sitting.examId } });
      if (!exam) throw new NotFoundException("Sitting not found");
      // A CLOSED exam takes no more answers, whatever this sitting's own timer
      // says (finding F78).
      if (exam.status !== "PUBLISHED") throw new ConflictException("This exam has been closed");
      if (this.timeUp(sitting.startedAt, exam, new Date())) {
        await this.finalize(tx, p, sitting.id, "EXPIRED");
        throw new ConflictException("Time is up — the sitting has been submitted automatically");
      }
      const order = sitting.questionIds as unknown as string[];
      if (!order.includes(questionId)) throw new BadRequestException("Not one of your questions");
      const q = await tx.cbtQuestion.findFirst({ where: { id: questionId }, select: { type: true } });
      if (q?.type !== "THEORY") throw new BadRequestException("That question is not a theory question");
      await tx.cbtTheoryAnswer.upsert({
        where: { sittingId_questionId: { sittingId, questionId } },
        // A re-save NEVER touches the mark: a marker's work is not undone by the
        // candidate (and after submission the sitting is no longer IN_PROGRESS).
        update: { text },
        create: {
          schoolId: p.schoolId,
          examId: sitting.examId,
          sittingId,
          questionId,
          studentId: p.userId,
          text,
        },
      });
      const answerTimes = { ...((sitting.answerTimes as Record<string, string> | null) ?? {}), [questionId]: new Date().toISOString() };
      await tx.cbtSitting.update({ where: { id: sitting.id }, data: { answerTimes: answerTimes as Prisma.InputJsonValue } });
      return { ok: true as const };
    });
  }

  /**
   * The VERTICAL marking queue: every candidate's answer to ONE question of one
   * exam. Marking a class question-by-question (rather than script-by-script) means
   * the mark scheme is internalised once and marks stay comparable — and it is a
   * single indexed read on (examId, questionId) rather than a scan of sittings.
   *
   * ANONYMOUS by default: candidates appear as a stable pseudonym, so a mark is not
   * coloured by whose script it is. Names appear once the question is fully marked,
   * or earlier if school-wide staff deliberately reveal them (audited).
   */
  async markingQueue(
    p: Principal,
    examId: string,
    questionId: string,
    opts: { reveal?: boolean } = {},
  ): Promise<CbtMarkingQueueDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const { question } = await this.requireMarkable(tx, p, examId, questionId);
      const rows = await tx.cbtTheoryAnswer.findMany({
        where: { examId, questionId },
        orderBy: { createdAt: "asc" },
        take: 500,
        select: { id: true, studentId: true, text: true, marksAwarded: true, comment: true, markedAt: true },
      });
      const marked = rows.filter((r) => r.marksAwarded !== null).length;
      // Reveal when marking for this question is COMPLETE (bias can no longer
      // apply), or when school-wide staff deliberately ask.
      const complete = rows.length > 0 && marked === rows.length;
      const reveal = complete || (!!opts.reveal && this.isSchoolWide(p));
      const names = reveal
        ? new Map(
            (
              await tx.user.findMany({
                where: { id: { in: [...new Set(rows.map((r) => r.studentId))] } },
                select: { id: true, name: true },
              })
            ).map((u: { id: string; name: string }) => [u.id, u.name] as const),
          )
        : new Map<string, string>();
      if (opts.reveal && this.isSchoolWide(p) && !complete) {
        await this.log(tx, p, "cbt.marking.reveal", examId, { questionId });
      }
      return {
        examId,
        questionId,
        prompt: question.prompt,
        markGuide: question.markGuide,
        maxMarks: question.maxMarks,
        marked,
        total: rows.length,
        anonymous: !reveal,
        answers: rows.map((r, i) => ({
          answerId: r.id,
          candidateLabel: `Candidate ${i + 1}`,
          studentName: reveal ? (names.get(r.studentId) ?? null) : null,
          text: r.text,
          marksAwarded: r.marksAwarded,
          comment: r.comment,
          markedAt: r.markedAt,
        })),
      };
    });
  }

  /** Award a mark. Human-only, bounded by the question's maxMarks, audited. */
  async markAnswer(p: Principal, answerId: string, marks: number, comment?: string | null): Promise<{ ok: true }> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const ans = await tx.cbtTheoryAnswer.findFirst({
        where: { id: answerId },
        select: { id: true, examId: true, questionId: true },
      });
      if (!ans) throw new NotFoundException("Answer not found");
      const { question } = await this.requireMarkable(tx, p, ans.examId, ans.questionId);
      if (!Number.isInteger(marks) || marks < 0 || marks > question.maxMarks) {
        throw new BadRequestException(`Marks must be a whole number from 0 to ${question.maxMarks}`);
      }
      await tx.cbtTheoryAnswer.update({
        where: { id: answerId },
        data: { marksAwarded: marks, comment: comment?.trim() || null, markedById: p.userId, markedAt: new Date() },
      });
      await this.log(tx, p, "cbt.marking.mark", answerId, { examId: ans.examId, questionId: ans.questionId, marks });
      return { ok: true as const };
    });
  }

  /**
   * Per-question marking progress for an exam. `provisional` is the gate on
   * publishing: while any theory answer is unmarked, a script's stored score is
   * only its objective part and must not be presented as final.
   */
  async markingProgress(p: Principal, examId: string): Promise<CbtMarkingProgressDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const exam = await tx.cbtExam.findFirst({ where: { id: examId } });
      if (!exam) throw new NotFoundException("Exam not found");
      // THIS ONE DOES NOT GO THROUGH `requireMarkable` — it takes no
      // questionId — so the guard there did not cover it, and it returns every
      // theory question's PROMPT. Found by driving all thirteen school-side
      // doors by direct id: twelve answered 404 and this one answered 200.
      this.assertNotAPlatformExam(exam);
      const bank = await tx.cbtQuestionBank.findFirst({ where: { id: exam.bankId } });
      if (!bank || !(await this.canTouchBank(tx, p, bank))) throw new NotFoundException("Exam not found");
      const rows = await tx.cbtTheoryAnswer.findMany({
        where: { examId },
        select: { questionId: true, marksAwarded: true },
      });
      if (rows.length === 0) return { examId, provisional: false, questions: [] };
      const ids = [...new Set(rows.map((r) => r.questionId))];
      const questions = await tx.cbtQuestion.findMany({
        where: { id: { in: ids } },
        select: { id: true, prompt: true, maxMarks: true },
      });
      const byId = new Map(questions.map((q) => [q.id, q] as const));
      const out = ids.map((qid) => {
        const mine = rows.filter((r) => r.questionId === qid);
        const q = byId.get(qid);
        return {
          questionId: qid,
          prompt: q?.prompt ?? "",
          maxMarks: q?.maxMarks ?? 1,
          marked: mine.filter((r) => r.marksAwarded !== null).length,
          total: mine.length,
        };
      });
      return { examId, provisional: out.some((q) => q.marked < q.total), questions: out };
    });
  }

  /**
   * ONE PRESS: record this exam's scores into every candidate's gradesheet.
   *
   * The score recorded is the WHOLE paper — Section A (auto-marked, 1 per correct)
   * plus Section B (the marks a human awarded) — scaled to the gradesheet's exam
   * component. An objective-only paper simply has no Section B, so its result
   * captures only the objective score.
   *
   * Refuses while marking is incomplete: a provisional total must never be filed
   * as a term grade. It writes through the SAME merge-aware component path the LMS
   * push uses, so the other three components (midterm / assignment / class note)
   * are preserved and the row stays DRAFT for the normal publish chain.
   *
   * Efficient by construction: three set-queries (sittings, theory marks, question
   * maxima) and one write per candidate — never a query per student.
   */
  async recordExamGrades(
    p: Principal,
    examId: string,
  ): Promise<{
    recorded: number;
    skipped: number;
    /** Results this push sent back to DRAFT — see the loop below. */
    revertedFromPublished: number;
    examMax: number;
    /** Why each skipped candidate was skipped — see the loop below. */
    reasons: { awaitingApproval: number; notInClass: number; unmarked: number; failed: number };
    /** WHICH gradesheet was written — a paper with no term of its own uses the
     *  school's current term, and the caller could not previously tell. */
    termId: string;
    termName: string;
  }> {
    const plan = await this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const exam = await tx.cbtExam.findFirst({ where: { id: examId } });
      if (!exam) throw new NotFoundException("Exam not found");
      // NOT A SCHOOL ASSESSMENT. Recording a platform scholarship exam into the
      // school's own gradebook would put a competition mark on a pupil's report
      // card as though the school had set it. The scholarship reads those
      // sittings itself, through `collectExamResults`.
      this.assertNotAPlatformExam(exam);
      const bank = await tx.cbtQuestionBank.findFirst({ where: { id: exam.bankId } });
      if (!bank || !p.permissions.includes(CBT_PERMISSIONS.CBT_MANAGE) || !(await this.canTouchBank(tx, p, bank))) {
        throw new NotFoundException("Exam not found");
      }
      if (!exam.classId) throw new BadRequestException("This paper is not aimed at a class, so it has no gradesheet to write to");
      if (!bank.subjectId) throw new BadRequestException("This paper's bank has no subject, so it has no gradesheet column");
      // WHICH TERM these marks land in. A paper that carries no term of its own
      // falls back to the school's CURRENT term — so pressing this in Second
      // Term for a First Term paper files the marks against Second Term. The
      // fallback is right (most papers are set and marked in the same term), but
      // it was silent: nothing in the response or the screen said which
      // gradesheet had just been written. It is reported now.
      const term = exam.termId
        ? await tx.term.findFirst({ where: { id: exam.termId }, select: { id: true, name: true } })
        : await tx.term.findFirst({ where: { isCurrent: true }, select: { id: true, name: true } });
      const termId = term?.id;
      if (!termId) throw new BadRequestException("No term is set for this paper and no current term is configured");

      // Only finished scripts are gradeable — so finish the ones that are over
      // first, or an abandoned tab silently costs that pupil their mark.
      await this.expireOverdueSittings(tx, p, exam);
      const sittings = await tx.cbtSitting.findMany({
        where: { examId, status: { in: ["SUBMITTED", "EXPIRED"] } },
        select: { id: true, studentId: true, score: true, questionIds: true },
      });
      if (sittings.length === 0) throw new ConflictException("No submitted scripts yet");

      // ONE read for every theory mark on this paper.
      const theory = await tx.cbtTheoryAnswer.findMany({
        where: { examId },
        select: { sittingId: true, questionId: true, marksAwarded: true },
      });
      if (theory.some((t) => t.marksAwarded === null)) {
        throw new ConflictException(
          "Some theory answers are still unmarked — finish marking before recording, so a provisional total is never filed as a grade.",
        );
      }
      // ONE read for the question maxima, to compute the paper's ceiling.
      const qIds = [...new Set(sittings.flatMap((sg) => (sg.questionIds as unknown as string[]) ?? []))];
      const questions = qIds.length
        ? await tx.cbtQuestion.findMany({ where: { id: { in: qIds } }, select: { id: true, type: true, maxMarks: true } })
        : [];
      const maxOf = new Map(questions.map((q) => [q.id, q.type === "THEORY" ? q.maxMarks : 1] as const));

      const marksBySitting = new Map<string, number>();
      for (const t of theory) {
        marksBySitting.set(t.sittingId, (marksBySitting.get(t.sittingId) ?? 0) + (t.marksAwarded ?? 0));
      }
      const rows = sittings.map((sg) => {
        const order = (sg.questionIds as unknown as string[]) ?? [];
        // The paper's ceiling for THIS script (papers are sampled per sitting).
        const paperMax = order.reduce((n, qid) => n + (maxOf.get(qid) ?? 1), 0);
        // The same definition the candidate's screen and the results table use.
        // This path was always right; they were not, and one named function is
        // what stops that happening again.
        const raw = scriptScore(sg.score, marksBySitting.get(sg.id) ?? 0);
        return { studentId: sg.studentId, raw, paperMax };
      });
      // The school's own exam maximum, resolved in the same tx that built the plan.
      const examMax =
        (await this.region.academicInTx(tx, p.schoolId)).grading.components.find((c: { key: string; max: number }) => c.key === "exam")
          ?.max ?? gradeComponentMax("exam");
      return { classId: exam.classId, subjectId: bank.subjectId, termId, termName: term?.name ?? "", rows, examMax };
    });

    // Scale to the gradesheet's exam component and write through the merge-aware
    // path (one call per candidate; each is an upsert, so re-pressing is safe).
    // The maximum is the SCHOOL's: a school that weights its exam /70 was having
    // every CBT result scaled to /60 and capped ten marks short of full.
    const { examMax } = plan;
    let recorded = 0;
    let skipped = 0;
    // WHY a candidate was skipped, not just how many.
    //
    // Every failure here used to be caught by one bare `catch` and counted as
    // "skipped", and the screen then announced "Scores recorded to the
    // gradesheet." on any 2xx without reading the numbers at all. So a press
    // that recorded NOTHING looked exactly like one that recorded everything.
    //
    // The reasons are not interchangeable. A candidate who left the class is
    // routine. Grades sitting in PENDING_APPROVAL is not: `applyExamComponent`
    // refuses while a publish request is under head-teacher/principal review, so
    // a whole class can be skipped for a reason the teacher can actually resolve
    // — and, believing the marks were filed, they would never look again until
    // the exam column came out empty on the report cards.
    const reasons = { awaitingApproval: 0, notInClass: 0, unmarked: 0, failed: 0 };
    // Results this push knocked back to DRAFT. Correct behaviour — changed marks
    // must be re-approved — and invisible: that subject comes OFF every live
    // report card until the head teacher and principal pass it again. The push
    // said "recorded" and nobody said the rest.
    let revertedFromPublished = 0;
    for (const r of plan.rows) {
      if (r.paperMax <= 0) {
        // Nothing to scale: the paper carries no marks for this candidate.
        skipped += 1;
        reasons.unmarked += 1;
        continue;
      }
      const scaled = Math.round((r.raw / r.paperMax) * examMax * 100) / 100;
      try {
        const applied = await this.termResults.applyExamComponent(p, {
          classId: plan.classId,
          subjectId: plan.subjectId,
          termId: plan.termId,
          studentId: r.studentId,
          exam: Math.min(scaled, examMax),
        });
        recorded += 1;
        if (applied.revertedFromPublished) revertedFromPublished += 1;
      } catch (err) {
        skipped += 1;
        if (err instanceof ConflictException) reasons.awaitingApproval += 1;
        else if (err instanceof NotFoundException) reasons.notInClass += 1;
        else reasons.failed += 1;
      }
    }
    await this.db.runAsTenant(this.ctx(p), (tx) =>
      this.log(tx, p, "cbt.exam.grades.record", examId, { recorded, skipped, examMax, reasons, revertedFromPublished }),
    );
    return { recorded, skipped, revertedFromPublished, examMax, reasons, termId: plan.termId, termName: plan.termName };
  }

  // --- exam integrity ------------------------------------------------------------

  /**
   * Record client-observed integrity events for the caller's OWN sitting.
   *
   * These are SIGNALS, not verdicts (Golden Rule #8): nothing here penalises,
   * voids or auto-submits. They are written to the shared integrity_signal table,
   * so they inherit the NDPR retention purge that governs all telemetry on minors.
   *
   * Once a sitting crosses the alert threshold, the subject teacher, head teacher
   * and principal are notified ONCE — per sitting, not per event, or a restless
   * candidate would bury the inbox that is supposed to make this reviewable.
   */
  async recordIntegrityEvents(
    p: Principal,
    sittingId: string,
    events: CbtIntegrityEventInput[],
  ): Promise<{ recorded: number; focusLosses: number; awayMs: number; alerted: boolean }> {
    if (!Array.isArray(events) || events.length === 0) return { recorded: 0, focusLosses: 0, awayMs: 0, alerted: false };
    if (events.length > CBT_INTEGRITY_BATCH_MAX) throw new BadRequestException("Too many events in one batch");

    const outcome = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      // OWN sitting only — 404-not-403, and only while it is live.
      const sitting = await tx.cbtSitting.findFirst({
        where: { id: sittingId, studentId: p.userId },
        select: { id: true, examId: true, status: true },
      });
      if (!sitting) throw new NotFoundException("Sitting not found");
      if (sitting.status !== "IN_PROGRESS") return null; // nothing to record on a closed script

      // NDPR CONSENT, THE SAME GATE THE OTHER PRODUCER OF THESE ROWS APPLIES.
      //
      // These are `IntegritySignal` rows — PASTE and FOCUS_LOSS about a minor
      // sitting an exam, the identical categories `ingestClientSignals` writes.
      // That path refuses to persist without consent for the child AND checks it
      // AGAIN at detection time; this exam hall, built later, asked neither. Two
      // producers of the same table, one gated and one not — Golden Rule #5 says
      // behavioural telemetry on minors is consent-bound wherever it comes from,
      // not wherever it happens to have been written first.
      //
      // DROPPED, NOT REFUSED. The pupil goes on sitting the exam exactly as
      // before: withholding consent for monitoring must never cost a child their
      // paper. Same posture as the assessment path, which returns quietly rather
      // than erroring.
      const consented = await this.consent.hasIntegrityConsent(
        { studentId: p.userId, schoolId: p.schoolId },
        tx,
      );
      if (!consented) return null;

      const rows = events
        .filter((e) => e.type === "FOCUS_LOSS" || e.type === "PASTE")
        .map((e) => {
          const awayMs = Math.max(0, Math.min(Number(e.awayMs ?? 0), 6 * 60 * 60 * 1000));
          const long = e.type === "FOCUS_LOSS" && awayMs >= CBT_INTEGRITY_LONG_ABSENCE_MS;
          return {
            schoolId: p.schoolId,
            sittingId,
            type: e.type as never,
            // A single long absence is more interesting than a brief blur.
            severity: (long ? "HIGH" : "LOW") as never,
            source: "CLIENT" as never,
            // CLIENT-observed and trivially bypassable, so never presented as
            // certain — the confidence says so explicitly.
            confidence: 0.5,
            evidence: (e.type === "FOCUS_LOSS"
              ? { awayMs }
              : { chars: Math.max(0, Math.min(Number(e.chars ?? 0), 100_000)) }) as unknown as Prisma.InputJsonValue,
            detector: "cbt-exam-room",
          };
        });
      if (rows.length === 0) return null;
      await tx.integritySignal.createMany({ data: rows });

      // Totals for THIS sitting, from the table (not the batch) — the client may
      // have posted several batches and could be restarted mid-exam.
      const all = await tx.integritySignal.findMany({
        where: { sittingId },
        select: { type: true, evidence: true },
      });
      const focus = all.filter((r) => r.type === "FOCUS_LOSS");
      const focusLosses = focus.length;
      const awayMs = focus.reduce((n, r) => n + Number((r.evidence as { awayMs?: number } | null)?.awayMs ?? 0), 0);
      return { recorded: rows.length, examId: sitting.examId, focusLosses, awayMs };
    });
    if (!outcome) return { recorded: 0, focusLosses: 0, awayMs: 0, alerted: false };

    const crossed =
      outcome.focusLosses >= CBT_INTEGRITY_FOCUS_ALERT_COUNT || outcome.awayMs >= CBT_INTEGRITY_FOCUS_ALERT_MS;
    let alerted = false;
    if (crossed) alerted = await this.alertIntegrity(p, sittingId, outcome.examId, outcome.focusLosses, outcome.awayMs);
    return { recorded: outcome.recorded, focusLosses: outcome.focusLosses, awayMs: outcome.awayMs, alerted };
  }

  /**
   * Notify the people who can act: the subject teacher for that class, plus the
   * head teacher and principal. ONCE per sitting — guarded by an audit-log marker,
   * so repeated batches (or a page reload) can't re-alert.
   */
  private async alertIntegrity(
    p: Principal,
    sittingId: string,
    examId: string,
    focusLosses: number,
    awayMs: number,
  ): Promise<boolean> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      // Idempotence: the marker IS the "already alerted" record.
      const already = await tx.auditLog.findFirst({
        where: { action: "cbt.integrity.alert", entityId: sittingId },
        select: { id: true },
      });
      if (already) return false;

      const exam = await tx.cbtExam.findFirst({
        where: { id: examId },
        select: { id: true, title: true, classId: true, bankId: true },
      });
      if (!exam) return false;
      const bank = exam.bankId
        ? await tx.cbtQuestionBank.findFirst({ where: { id: exam.bankId }, select: { subjectId: true } })
        : null;
      const student = await tx.user.findFirst({ where: { id: p.userId }, select: { name: true } });

      const recipients = new Set<string>();
      // The subject teacher for this class — the person who set the paper.
      if (exam.classId && bank?.subjectId) {
        const cst = await tx.classSubjectTeacher.findMany({
          where: { classId: exam.classId, subjectId: bank.subjectId },
          select: { teacherId: true },
        });
        for (const t of cst) recipients.add(t.teacherId);
      }
      // Head teacher + principal — oversight, per the request.
      const leaders = await tx.user.findMany({
        where: { roles: { some: { role: { name: { in: ["head_teacher", "principal"] } } } } },
        select: { id: true },
      });
      for (const l of leaders) recipients.add(l.id);
      recipients.delete(p.userId); // never notify the candidate as a reviewer

      const seconds = Math.round(awayMs / 1000);
      for (const recipientId of recipients) {
        await this.notifications
          .enqueue(
            { schoolId: p.schoolId, userId: p.userId },
            {
              recipientId,
              type: "INTEGRITY_SIGNAL",
              title: `Exam integrity — ${exam.title}`,
              body:
                `${student?.name ?? "A candidate"} left the exam ${focusLosses} time(s), ${seconds}s away in total. ` +
                `These are signals for your review, not a finding of malpractice — open the exam's integrity report to see the evidence.`,
              channels: ["EMAIL"],
            },
          )
          .catch(() => undefined);
      }
      await this.log(tx, p, "cbt.integrity.alert", sittingId, { examId, focusLosses, awayMs, notified: recipients.size });
      return true;
    });
  }

  /**
   * Per-candidate integrity summary for an exam (staff). One read of the signals
   * plus one batched name lookup — never a query per candidate.
   */
  async examIntegrity(p: Principal, examId: string): Promise<CbtIntegritySummaryDto[]> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const exam = await tx.cbtExam.findFirst({ where: { id: examId }, select: { id: true, bankId: true } });
      if (!exam) throw new NotFoundException("Exam not found");
      const bank = await tx.cbtQuestionBank.findFirst({ where: { id: exam.bankId } });
      if (!bank || !p.permissions.includes(CBT_PERMISSIONS.CBT_MANAGE) || !(await this.canTouchBank(tx, p, bank))) {
        throw new NotFoundException("Exam not found");
      }
      const sittings = await tx.cbtSitting.findMany({ where: { examId }, select: { id: true, studentId: true } });
      // SECURITY (Golden Rule #5): an integrity read on minors is audited — and
      // BEFORE the empty return, so "looked and found nobody" is on the trail
      // too. The results read beside this always logged; this one named pupils
      // against their focus and paste signals and recorded nothing.
      await this.log(tx, p, "cbt.exam.integrity_read", examId, { sittings: sittings.length });
      if (sittings.length === 0) return [];
      const signals = await tx.integritySignal.findMany({
        where: { sittingId: { in: sittings.map((sg) => sg.id) } },
        select: { sittingId: true, type: true, evidence: true },
      });
      const alerts = await tx.auditLog.findMany({
        where: { action: "cbt.integrity.alert", entityId: { in: sittings.map((sg) => sg.id) } },
        select: { entityId: true },
      });
      const alertedIds = new Set(alerts.map((a: { entityId: string }) => a.entityId));
      const names = new Map(
        (
          await tx.user.findMany({
            where: { id: { in: [...new Set(sittings.map((sg) => sg.studentId))] } },
            select: { id: true, name: true },
          })
        ).map((u: { id: string; name: string }) => [u.id, u.name] as const),
      );
      return sittings
        .map((sg) => {
          const mine = signals.filter((x) => x.sittingId === sg.id);
          const focus = mine.filter((x) => x.type === "FOCUS_LOSS");
          return {
            sittingId: sg.id,
            studentId: sg.studentId,
            studentName: names.get(sg.studentId) ?? "Unknown",
            focusLosses: focus.length,
            awayMs: focus.reduce((n, r) => n + Number((r.evidence as { awayMs?: number } | null)?.awayMs ?? 0), 0),
            pastes: mine.filter((x) => x.type === "PASTE").length,
            alerted: alertedIds.has(sg.id),
          };
        })
        // Most concerning first, so a reviewer sees the outliers immediately.
        .sort((a, b) => b.awayMs - a.awayMs || b.focusLosses - a.focusLosses);
    });
  }

  /** Shared gate: the caller may mark this exam's question, and it IS theory. */
  private async requireMarkable(
    tx: TenantTx,
    p: Principal,
    examId: string,
    questionId: string,
  ): Promise<{ question: { prompt: string; markGuide: string | null; maxMarks: number } }> {
    const exam = await tx.cbtExam.findFirst({ where: { id: examId }, select: { id: true, bankId: true } });
    if (!exam) throw new NotFoundException("Exam not found");
    const bank = await tx.cbtQuestionBank.findFirst({ where: { id: exam.bankId } });
    // Marking is AUTHORING-level access: cbt.manage plus the bank's own scope, so a
    // teacher marks only their own subject's papers. 404-not-403 otherwise.
    if (!bank || !p.permissions.includes(CBT_PERMISSIONS.CBT_MANAGE) || !(await this.canTouchBank(tx, p, bank))) {
      throw new NotFoundException("Exam not found");
    }
    // MARKING IS THE LAST DOOR ONTO A PLATFORM PAPER, and it is a wide one:
    // what this returns is the question's PROMPT and its `markGuide` — the
    // marking scheme, which for a theory question IS the answer — together with
    // every candidate's script. `canTouchBank` is true for school-wide staff,
    // so without this the leadership of a candidate's own school could read a
    // cross-school paper's model answers, and `markAnswer` beside it could set
    // the marks in a competition their pupil is in.
    //
    // TWO of the three marking routes resolve through here — `markingQueue`
    // and `markAnswer` — so this covers the one that READS a script and the one
    // that WRITES a mark. `markingProgress` takes no questionId and does NOT
    // come this way; it carries the guard itself, and I only found that by
    // driving every door rather than by reading the call graph.
    this.assertNotAPlatformBank(bank);
    const question = await tx.cbtQuestion.findFirst({
      where: { id: questionId },
      select: { prompt: true, markGuide: true, maxMarks: true, type: true, bankId: true },
    });
    if (!question || question.bankId !== exam.bankId) throw new NotFoundException("Question not found");
    if (question.type !== "THEORY") throw new BadRequestException("That question is auto-marked, not marked by hand");
    return { question };
  }

  // --- internals ---------------------------------------------------------------


  /**
   * Finalise any sitting on this paper whose time is up but which is still
   * IN_PROGRESS.
   *
   * A sitting expires "on read" — but the only read that did it was the PUPIL's
   * own (`getSitting` is scoped to `studentId: p.userId`). A pupil who closed
   * the laptop and never came back left the row IN_PROGRESS for ever: the
   * results page showed them still sitting an exam that ended weeks ago, and
   * `pushToGradebook` takes only SUBMITTED/EXPIRED, so their script was never
   * marked and the gradesheet was quietly one candidate short. The push reported
   * how many it wrote, not who it left out.
   *
   * Called from BOTH staff doors — reading the results and pushing to the
   * gradebook — because a sitting must not depend on which one they opened
   * first. Their work is still scored: EXPIRED marks what was answered, exactly
   * as it does for a pupil who runs out of time with the tab open.
   */
  private async expireOverdueSittings(tx: TenantTx, p: Principal, exam: { id: string; durationMinutes: number; endAt: Date }): Promise<number> {
    const open = await tx.cbtSitting.findMany({
      where: { examId: exam.id, status: "IN_PROGRESS" },
      select: { id: true, startedAt: true },
    });
    const now = new Date();
    let expired = 0;
    for (const s of open as Array<{ id: string; startedAt: Date | null }>) {
      // A sitting with no start time cannot be timed, so it is not overdue —
      // leave it for a human rather than crash a teacher's gradebook push on a
      // row that should not exist.
      if (!s.startedAt || !this.timeUp(s.startedAt, exam, now)) continue;
      await this.finalize(tx, p, s.id, "EXPIRED");
      expired++;
    }
    return expired;
  }

  private timeUp(startedAt: Date, exam: { durationMinutes: number; endAt: Date }, now: Date): boolean {
    const deadline = Math.min(
      startedAt.getTime() + exam.durationMinutes * 60_000 + SUBMIT_GRACE_MS,
      exam.endAt.getTime() + SUBMIT_GRACE_MS,
    );
    return now.getTime() > deadline;
  }

  /** Score + close a sitting (optimistic: only the IN_PROGRESS row transitions). */
  private async finalize(tx: TenantTx, p: Principal, sittingId: string, status: "SUBMITTED" | "EXPIRED"): Promise<void> {
    const sitting = await tx.cbtSitting.findFirst({ where: { id: sittingId } });
    if (!sitting || sitting.status !== "IN_PROGRESS") return;
    const { score, total } = await this.scoreOf(tx, sitting);
    const updated = await tx.cbtSitting.updateMany({
      where: { id: sittingId, status: "IN_PROGRESS" },
      data: { status, submittedAt: new Date(), score, total },
    });
    if (updated.count > 0) {
      await this.log(tx, p, "cbt.sitting.finalize", sittingId, { status, score, total });
    }
  }

  /** The objective score and the paper's ceiling — ONE rule, used on close and
   *  when answers given offline reach a closed sitting (syncAnswers). */
  private async scoreOf(tx: TenantTx, sitting: { questionIds: unknown; answers: unknown }): Promise<{ score: number; total: number }> {
    const order = sitting.questionIds as unknown as string[];
    const answers = (sitting.answers as Record<string, number> | null) ?? {};
    const questions = await tx.cbtQuestion.findMany({
      where: { id: { in: order } },
      select: { id: true, answerIndex: true, type: true, maxMarks: true },
    });
    // Only OBJECTIVE questions auto-mark. Theory marks are awarded by a human
    // later (Golden Rule #8), so the stored score is the objective part and the
    // sitting reads as PROVISIONAL until every theory answer has been marked.
    const objective = questions.filter((q) => q.type !== "THEORY");
    const correctOf = new Map(objective.map((q) => [q.id, q.answerIndex]));
    const score = objective.reduce(
      (n, q) => (answers[q.id] != null && answers[q.id] === correctOf.get(q.id) ? n + 1 : n),
      0,
    );
    // `total` is the whole paper's mark ceiling: 1 per objective + maxMarks per
    // theory, so a partially-marked script never looks like a low score.
    const total = questions.reduce((n, q) => n + (q.type === "THEORY" ? q.maxMarks : 1), 0);
    return { score, total };
  }

  /** The student-safe view: answerIndex appears ONLY after the sitting closes
   *  AND the exam's answer key has been RELEASED (teacher requested, principal
   *  approved). Until then the score alone is visible. */
  private async sittingView(
    tx: TenantTx,
    exam: { id: string; title: string; durationMinutes: number; endAt: Date; answerRelease: string },
    sitting: {
      id: string;
      status: string;
      startedAt: Date;
      submittedAt: Date | null;
      questionIds: unknown;
      answers: unknown;
      score: number | null;
      total: number | null;
    },
    p: Principal,
  ): Promise<CbtSittingViewDto> {
    const order = sitting.questionIds as string[];
    const rows = await tx.cbtQuestion.findMany({
      where: { id: { in: order } },
      // NOTE: markGuide is deliberately NOT selected — a mark scheme must never
      // travel on a candidate-facing shape, not even to be dropped later.
      select: { id: true, prompt: true, choices: true, answerIndex: true, type: true, maxMarks: true },
    });
    const byId = new Map(rows.map((q) => [q.id, q]));
    const finished = sitting.status !== "IN_PROGRESS";
    const released = exam.answerRelease === "RELEASED";
    const deadline = Math.min(sitting.startedAt.getTime() + exam.durationMinutes * 60_000, exam.endAt.getTime());
    // Theory answers live in their own rows (one per question), so the sitter's
    // saved text comes from there rather than the sitting's JSON blob.
    const theoryRows = await tx.cbtTheoryAnswer.findMany({
      where: { sittingId: sitting.id },
      select: { questionId: true, text: true, marksAwarded: true },
    });
    const theoryAnswers: Record<string, string> = {};
    for (const r of theoryRows) theoryAnswers[r.questionId] = r.text;
    // PROVISIONAL: the stored score is only the objective part until every theory
    // answer has been marked by a human.
    const provisional = finished && theoryRows.some((r) => r.marksAwarded === null);
    void p;
    return {
      sittingId: sitting.id,
      examId: exam.id,
      examTitle: exam.title,
      status: sitting.status,
      startedAt: sitting.startedAt,
      deadline: new Date(deadline),
      submittedAt: sitting.submittedAt,
      // The objective part PLUS every theory mark awarded so far. Partial marks
      // are included while `provisional` is true — that flag is what says the
      // number is not final, and showing a lower figure would be less true, not
      // safer.
      score: finished ? scriptScore(sitting.score, theoryRows.reduce((n, r) => n + (r.marksAwarded ?? 0), 0)) : null,
      total: finished ? sitting.total : null,
      answers: (sitting.answers as Record<string, number> | null) ?? {},
      answersReleased: released,
      theoryAnswers,
      provisional,
      questions: order
        .map((qid) => byId.get(qid))
        .filter((q): q is NonNullable<typeof q> => Boolean(q))
        .map((q) => ({
          id: q.id,
          prompt: q.prompt,
          choices: q.choices as unknown as string[],
          // SERVER AUTHORITY: the key is withheld until the sitting is closed
          // AND the exam's release was approved by the principal.
          answerIndex: finished && released ? q.answerIndex : null,
          type: q.type,
          maxMarks: q.maxMarks,
          // NOTE: markGuide is deliberately absent — a mark scheme is
          // marker-only and must never reach a candidate.
        })),
    };
  }

  /**
   * Map a PAGE of exams in two queries, not two per exam.
   *
   * `toExamDto` issues a `count` and a `findFirst` per exam, and `listExams`
   * awaited it in a sequential loop: 100 exams was 201 round trips, measured at
   * ~134 ms of work on a five-year fixture, all inside one transaction holding a
   * pooled connection. A query per row is the multiplier this repo records
   * against; at 5,000 schools it is also pool pressure, which surfaces as the
   * 503 a busy pool already answers with.
   */
  private async toExamDtos(
    tx: TenantTx,
    exams: Array<Parameters<CbtService["toExamDto"]>[1]>,
    p: Principal,
  ): Promise<CbtExamDto[]> {
    if (exams.length === 0) return [];
    const ids = exams.map((e) => e.id);
    const [counts, mine] = await Promise.all([
      // Counted in the DATABASE, grouped — never a count per row.
      tx.cbtSitting.groupBy({ by: ["examId"], where: { examId: { in: ids } }, _count: { _all: true } }),
      tx.cbtSitting.findMany({
        where: { examId: { in: ids }, studentId: p.userId },
        select: { id: true, examId: true, status: true },
      }),
    ]);
    const byExam = new Map(
      (counts as Array<{ examId: string; _count: { _all: number } }>).map((c) => [c.examId, c._count._all]),
    );
    const own = new Map(
      (mine as Array<{ id: string; examId: string; status: string }>).map((m) => [m.examId, m]),
    );
    return exams.map((e) => ({
      id: e.id,
      title: e.title,
      bankId: e.bankId,
      classId: e.classId,
      questionCount: e.questionCount,
      durationMinutes: e.durationMinutes,
      startAt: e.startAt,
      endAt: e.endAt,
      status: e.status,
      answerRelease: e.answerRelease,
      answersReleasedAt: e.answersReleasedAt,
      // A missing group means zero sittings, not a missing exam.
      sittings: byExam.get(e.id) ?? 0,
      mySittingId: own.get(e.id)?.id ?? null,
      mySittingStatus: own.get(e.id)?.status ?? null,
    }));
  }

  private async toExamDto(
    tx: TenantTx,
    exam: {
      id: string;
      title: string;
      bankId: string;
      classId: string | null;
      questionCount: number;
      durationMinutes: number;
      startAt: Date;
      endAt: Date;
      status: string;
      answerRelease: string;
      answersReleasedAt: Date | null;
    },
    p: Principal,
  ): Promise<CbtExamDto> {
    const [sittings, mine] = await Promise.all([
      tx.cbtSitting.count({ where: { examId: exam.id } }),
      tx.cbtSitting.findFirst({ where: { examId: exam.id, studentId: p.userId }, select: { id: true, status: true } }),
    ]);
    return {
      id: exam.id,
      title: exam.title,
      bankId: exam.bankId,
      classId: exam.classId,
      questionCount: exam.questionCount,
      durationMinutes: exam.durationMinutes,
      startAt: exam.startAt,
      endAt: exam.endAt,
      status: exam.status,
      answerRelease: exam.answerRelease,
      answersReleasedAt: exam.answersReleasedAt,
      sittings,
      mySittingId: mine?.id ?? null,
      mySittingStatus: mine?.status ?? null,
    };
  }

  private async log(tx: TenantTx, p: Principal, action: string, entityId: string, metadata: Record<string, unknown>) {
    await this.audit.record(
      { actorId: p.userId, action, entity: "cbt", entityId, schoolId: p.schoolId, metadata },
      tx,
    );
  }
}
