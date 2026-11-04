// =============================================================================
// SubjectSyllabus — the scheme of work a subject teacher plans and works to
// =============================================================================
// LmsContent holds individual items — a material, a quiz, a forum thread — but
// nothing said what a TERM is meant to cover. So "are we on schedule in JSS2
// Physics?" could not be answered without reading every item and remembering the
// plan, which means in practice it was never answered at all.
//
// This is that plan: one per (class, subject, term), owned by whoever teaches it,
// with the weeks underneath. Marking a week TAUGHT is what makes it a living
// document rather than a file — and it is the only thing that makes progress
// answerable, for the teacher and for whoever asks them.
//
// SCOPING follows the pattern LmsService established: a coarse permission gates
// the endpoint, a membership join narrows the rows, and RLS backstops. Writing a
// plan is for the person who TEACHES that subject to that class — read is wider,
// because a head of department who cannot see the plan cannot review it.
// =============================================================================

import { BadRequestException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
  type TenantTx,
} from "../integrity/integrity.foundation";
import { teachesSubjectInClass } from "../common/teaches";

/** Who may SEE and review any plan in the school, without teaching it. */
const SYLLABUS_WIDE_ROLES = new Set(["school_admin", "principal", "head_teacher", "board", "junior_admin"]);
/**
 * Who may WRITE any plan without teaching it — a much smaller set. Reading and
 * reviewing are not editing: this set used to be the write bypass too, so the
 * read-only `board` (and junior_admin) could rewrite or delete every teacher's
 * scheme of work (finding F38). Exported so the page offers Edit to the same
 * people the API lets save.
 */
export const SYLLABUS_WRITE_ROLES = new Set(["school_admin", "principal"]);

const ITEM_STATUSES = ["PLANNED", "TAUGHT"] as const;

interface SyllabusItemInput {
  /** The row's own id, echoed back from the read. Absent for a new row. */
  id?: string;
  week: number;
  topic: string;
  objectives?: string | null;
  resources?: string | null;
}

@Injectable()
export class SyllabusService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }
  private isWide(p: Principal): boolean {
    return p.roles.some((r) => SYLLABUS_WIDE_ROLES.has(r));
  }

  /**
   * May this caller WRITE the plan for (class, subject)?
   *
   * The teacher of that offering, or school-wide leadership. Checked against
   * `class_subject_teacher`, which is the same row that decides who may enter
   * marks for it — so the person who teaches the subject is the person who plans
   * it, and the two can never drift apart.
   */
  private async assertCanWrite(tx: TenantTx, p: Principal, classId: string, subjectId: string) {
    if (p.roles.some((r) => SYLLABUS_WRITE_ROLES.has(r))) return;
    // The SHARED definition — this file had the rule right and wrote it by
    // hand, which is how the LMS content service came to write a fourth copy
    // and get it wrong.
    // 404, not 403: a teacher probing another class's plan learns nothing about
    // whether it exists.
    if (!(await teachesSubjectInClass(tx, p.userId, classId, subjectId))) throw new NotFoundException("Not found");
  }

  /** Read scope: leadership sees all; a teacher sees the subjects they teach. */
  private async visibleClassSubjects(tx: TenantTx, p: Principal): Promise<Set<string> | null> {
    if (this.isWide(p)) return null; // null = unrestricted
    const rows = (await tx.classSubjectTeacher.findMany({
      where: { teacherId: p.userId },
      select: { classId: true, subjectId: true },
    })) as Array<{ classId: string; subjectId: string }>;
    return new Set(rows.map((r) => `${r.classId}:${r.subjectId}`));
  }

  /**
   * The plan for one offering in one term, with its weeks and a progress count.
   *
   * Returns null rather than 404 when none exists yet: "this subject has no plan
   * for this term" is the normal state at the start of a term and the thing the
   * screen most needs to say, not an error.
   */
  async get(p: Principal, args: { classId: string; subjectId: string; termId: string }) {
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const visible = await this.visibleClassSubjects(tx, p);
      if (visible && !visible.has(`${args.classId}:${args.subjectId}`)) throw new NotFoundException("Not found");
      const row = (await tx.subjectSyllabus.findFirst({
        where: { classId: args.classId, subjectId: args.subjectId, termId: args.termId },
      })) as { id: string; overview: string | null; ownerId: string; updatedAt: Date } | null;
      if (!row) return null;
      const items = (await tx.subjectSyllabusItem.findMany({
        where: { syllabusId: row.id },
        orderBy: [{ week: "asc" }, { createdAt: "asc" }],
      })) as Array<{ id: string; week: number; topic: string; objectives: string | null; resources: string | null; status: string; taughtAt: Date | null }>;
      const taught = items.filter((i) => i.status === "TAUGHT").length;
      return {
        id: row.id,
        overview: row.overview,
        ownerId: row.ownerId,
        updatedAt: row.updatedAt,
        items,
        // Computed, never stored: a stored count is one more thing that can
        // disagree with the rows it counts.
        progress: { taught, total: items.length, percent: items.length ? Math.round((taught / items.length) * 100) : null },
      };
    });
  }

  /** Every plan the caller may see for a term — the review view. */
  async listForTerm(p: Principal, termId: string) {
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const visible = await this.visibleClassSubjects(tx, p);
      // WHICH OFFERINGS THIS TEACHER TEACHES IS PART OF THE QUERY. This read the
      // 500 most recently updated syllabuses in the whole school and then kept
      // the caller's own — so a teacher whose plan had not been touched lately
      // saw NOTHING, and the more active the school the emptier their screen.
      // The cap has to bound the caller's own rows, not the school's.
      const mine = (await tx.subjectSyllabus.findMany({
        where: {
          termId,
          ...(visible
            ? {
                OR: [...visible].map((k) => {
                  const [classId, subjectId] = k.split(":");
                  return { classId, subjectId };
                }),
              }
            : {}),
        },
        orderBy: { updatedAt: "desc" },
        take: 500,
      })) as Array<{ id: string; classId: string; subjectId: string; ownerId: string; updatedAt: Date }>;
      if (mine.length === 0) return [];
      const counts = (await tx.subjectSyllabusItem.groupBy({
        by: ["syllabusId", "status"],
        where: { syllabusId: { in: mine.map((m) => m.id) } },
        _count: { _all: true },
      } as never)) as unknown as Array<{ syllabusId: string; status: string; _count: { _all: number } }>;
      const tally = new Map<string, { taught: number; total: number }>();
      for (const c of counts) {
        const t = tally.get(c.syllabusId) ?? { taught: 0, total: 0 };
        t.total += c._count._all;
        if (c.status === "TAUGHT") t.taught += c._count._all;
        tally.set(c.syllabusId, t);
      }
      // NAMES, batched: a row of ids is not something a head teacher can read.
      const [classes, subjects] = await Promise.all([
        tx.class.findMany({ where: { id: { in: [...new Set(mine.map((m) => m.classId))] } }, select: { id: true, name: true } }) as Promise<Array<{ id: string; name: string }>>,
        tx.subject.findMany({ where: { id: { in: [...new Set(mine.map((m) => m.subjectId))] } }, select: { id: true, name: true } }) as Promise<Array<{ id: string; name: string }>>,
      ]);
      const classNames = new Map(classes.map((c) => [c.id, c.name]));
      const subjectNames = new Map(subjects.map((c) => [c.id, c.name]));
      return mine.map((r) => {
        const t = tally.get(r.id) ?? { taught: 0, total: 0 };
        return {
          id: r.id,
          classId: r.classId,
          className: classNames.get(r.classId) ?? "—",
          subjectId: r.subjectId,
          subjectName: subjectNames.get(r.subjectId) ?? "—",
          ownerId: r.ownerId,
          updatedAt: r.updatedAt,
          progress: { ...t, percent: t.total ? Math.round((t.taught / t.total) * 100) : null },
        };
      });
    });
  }

  /**
   * Create or replace the plan for one offering in one term.
   *
   * The weeks are replaced wholesale rather than diffed. A scheme of work is
   * edited as a document — rows reordered, merged, renumbered — and diffing that
   * by index reliably attaches the wrong topic to the wrong week. Replacing is
   * the honest operation, and the TAUGHT flags are carried across by (week,
   * topic) so a teacher who fixes a typo in week 9 does not lose the record of
   * having taught weeks 1-8.
   */
  async upsert(
    p: Principal,
    args: { classId: string; subjectId: string; termId: string },
    input: { overview?: string | null; items: SyllabusItemInput[] },
  ) {
    if (input.items.length > 60) {
      throw new BadRequestException("A term plan cannot have more than 60 entries.");
    }
    for (const it of input.items) {
      if (!Number.isInteger(it.week) || it.week < 1 || it.week > 60) {
        throw new BadRequestException(`Week must be a whole number between 1 and 60 (got ${it.week}).`);
      }
      if (!it.topic?.trim()) throw new BadRequestException("Every entry needs a topic.");
    }
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      await this.assertCanWrite(tx, p, args.classId, args.subjectId);
      const existing = (await tx.subjectSyllabus.findFirst({
        where: { classId: args.classId, subjectId: args.subjectId, termId: args.termId },
        select: { id: true },
      })) as { id: string } | null;

      let syllabusId: string;
      // A ROW KEEPS ITS IDENTITY ACROSS AN EDIT.
      //
      // This used to delete every item and recreate it, carrying the TAUGHT flag
      // forward by matching `(week, topic)`. The intent was right — the panel's
      // own note says "an edit is not a reset" — and deriving identity from
      // CONTENTS cost two things, both measured live:
      //
      //   • renaming a taught week LOST its taught mark: fixing a typo in
      //     "Week 1 — number" turned TAUGHT back to PLANNED;
      //   • every lesson filed against the plan was SILENTLY UNLINKED.
      //     `lms_content.syllabusItemId` is ON DELETE SET NULL, so editing an
      //     UNRELATED week nulled the link on a lesson filed against week 2 —
      //     and `updateContent` accepts no `syllabusItemId`, so a teacher cannot
      //     put it back.
      //
      // Week is NOT a key either: the schema says "duplicates are allowed
      // because a topic can span weeks". The only stable identity is the row's
      // id, which the read already returns, so the client echoes it back.
      // Reordering, merging and renumbering all still work — identity travels
      // WITH the row instead of being re-derived from what it says.
      const keepIds = new Set(input.items.map((i) => i.id).filter(Boolean) as string[]);
      const taughtBefore = new Map<string, Date | null>();
      if (existing) {
        syllabusId = existing.id;
        const prior = (await tx.subjectSyllabusItem.findMany({
          where: { syllabusId },
          select: { id: true, week: true, topic: true, status: true, taughtAt: true },
        })) as Array<{ id: string; week: number; topic: string; status: string; taughtAt: Date | null }>;
        // THE OLD (week, topic) CARRY IS KEPT AS A FALLBACK, for a caller that
        // sends no ids — an older tab still open, or anything driving the API
        // directly. Without it, identity-by-id would DELETE every row such a
        // client submits and recreate it PLANNED: strictly worse than the
        // behaviour it replaced. Caught by the existing suite, which drives
        // exactly that shape.
        for (const t of prior) {
          if (t.status === "TAUGHT") taughtBefore.set(`${t.week}:${t.topic.trim().toLowerCase()}`, t.taughtAt);
        }
        const mine = new Set(prior.map((r) => r.id));
        // An id from ANOTHER plan would otherwise let one offering's edit adopt
        // or delete another's row — the same check `validateSyllabusTopic` makes
        // one file over, for the same reason.
        for (const id of keepIds) {
          if (!mine.has(id)) throw new BadRequestException("That syllabus row belongs to a different plan.");
        }
        await tx.subjectSyllabus.update({
          where: { id: syllabusId },
          data: { overview: input.overview ?? null },
        });
        // Only the rows the teacher actually removed.
        const dropped = prior.map((r) => r.id).filter((id) => !keepIds.has(id));
        if (dropped.length > 0) await tx.subjectSyllabusItem.deleteMany({ where: { id: { in: dropped } } });
      } else {
        const created = await tx.subjectSyllabus.create({
          data: {
            schoolId: p.schoolId,
            classId: args.classId,
            subjectId: args.subjectId,
            termId: args.termId,
            overview: input.overview ?? null,
            ownerId: p.userId,
          },
        });
        syllabusId = created.id;
      }

      // Existing rows are UPDATED in place — the id survives, and with it the
      // taught mark and every lesson filed against that topic. `status` and
      // `taughtAt` are deliberately NOT written here: they are owned by the
      // one-click "mark taught" action, and an edit of the text must not move
      // them in either direction.
      const fresh = input.items.filter((it) => !it.id);
      for (const it of input.items) {
        if (!it.id) continue;
        await tx.subjectSyllabusItem.update({
          where: { id: it.id },
          data: {
            week: it.week,
            topic: it.topic.trim(),
            objectives: it.objectives?.trim() || null,
            resources: it.resources?.trim() || null,
          },
        });
      }
      if (fresh.length > 0) {
        await tx.subjectSyllabusItem.createMany({
          data: fresh.map((it) => {
            // Only reachable for a row with no id — see the fallback above.
            const carried = taughtBefore.get(`${it.week}:${it.topic.trim().toLowerCase()}`);
            return {
              schoolId: p.schoolId,
              syllabusId,
              week: it.week,
              topic: it.topic.trim(),
              objectives: it.objectives?.trim() || null,
              resources: it.resources?.trim() || null,
              status: carried !== undefined ? "TAUGHT" : "PLANNED",
              taughtAt: carried ?? null,
            };
          }),
        });
      }
      await this.log(tx, p, "lms.syllabus.upsert", syllabusId, {
        classId: args.classId,
        subjectId: args.subjectId,
        termId: args.termId,
        items: input.items.length,
        // What the edit actually did, rather than how many flags were carried:
        // rows now KEEP their identity, so nothing is carried at all.
        kept: input.items.filter((i) => i.id).length,
        added: input.items.filter((i) => !i.id).length,
      });
      return { id: syllabusId, items: input.items.length };
    });
  }

  /** Mark one week taught, or put it back to planned. */
  /**
   * COPY THIS TERM PLAN ONTO THE OTHER ARMS OF THE SAME STREAM.
   *
   * A syllabus is keyed `(classId, subjectId, termId)`, so SS1 Science A, B and
   * C each need their own — and a scheme of work is normally the SAME across
   * arms. Without this, writing one plan meant writing it three times, and the
   * third could quietly differ from the first. Subjects already had
   * `copy-to-arms`; the plan that says what to teach in which week did not.
   *
   * SKIPS AN ARM THAT ALREADY HAS A PLAN, never overwrites it, for the two
   * reasons `copySubjectsToArms` gives for `skipDuplicates`:
   *
   *   - it must be SAFE TO PRESS TWICE. A destructive copy is a button nobody
   *     can press with confidence, because getting it wrong destroys work.
   *   - an arm's plan may have been ADJUSTED — week 6 moved, a topic rewritten —
   *     and the person who loses that work is not the person pressing the
   *     button. Replacing one plan should be a deliberate act on that arm.
   *
   * Each skip is NAMED with its reason, so "copied to 1 of 3" never has to be
   * guessed at.
   *
   * WEEKS ARE COPIED AS PLANNED. `status` and `taughtAt` record what an arm has
   * actually taught; carrying "taught" across would assert a lesson that never
   * happened in that room.
   */
  async copyToArms(
    p: Principal,
    args: { classId: string; subjectId: string; termId: string },
  ): Promise<{ copied: Array<{ classId: string; className: string; weeks: number }>; skipped: Array<{ className: string; reason: string }> }> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      await this.assertCanWrite(tx, p, args.classId, args.subjectId);
      const source = (await tx.subjectSyllabus.findFirst({
        where: { classId: args.classId, subjectId: args.subjectId, termId: args.termId },
        select: { id: true, overview: true },
      })) as { id: string; overview: string | null } | null;
      if (!source) throw new NotFoundException("There is no plan for this subject and term to copy.");
      const items = (await tx.subjectSyllabusItem.findMany({
        where: { syllabusId: source.id },
        select: { week: true, topic: true, objectives: true, resources: true },
        orderBy: { week: "asc" },
      })) as Array<{ week: number; topic: string; objectives: string | null; resources: string | null }>;
      if (items.length === 0) throw new BadRequestException("This plan has no weeks to copy.");

      const { siblings } = await this.arms(tx, args.classId);
      const copied: Array<{ classId: string; className: string; weeks: number }> = [];
      const skipped: Array<{ className: string; reason: string }> = [];

      for (const arm of siblings) {
        // THE ARM MUST ACTUALLY OFFER THE SUBJECT. Copying a Physics plan onto an
        // arm that does not teach Physics would create a plan for an offering
        // that does not exist — findable from nowhere and confusing when it is.
        const offers = (await tx.classSubjectTeacher.findFirst({
          where: { classId: arm.id, subjectId: args.subjectId },
          select: { id: true, teacherId: true },
        })) as { id: string; teacherId: string } | null;
        if (!offers) {
          skipped.push({ className: arm.name, reason: "does not offer this subject" });
          continue;
        }
        const existing = await tx.subjectSyllabus.findFirst({
          where: { classId: arm.id, subjectId: args.subjectId, termId: args.termId },
          select: { id: true },
        });
        if (existing) {
          skipped.push({ className: arm.name, reason: "already has a plan for this term" });
          continue;
        }
        const created = (await tx.subjectSyllabus.create({
          data: {
            schoolId: p.schoolId,
            classId: arm.id,
            subjectId: args.subjectId,
            termId: args.termId,
            // The term's aims travel with the weeks — they are the top of the
            // same plan, and a copy without them is half a plan.
            overview: source.overview,
            // OWNED BY THE ARM'S OWN SUBJECT TEACHER, not by whoever pressed the
            // button. They are the person who will teach it and adjust week 6;
            // a principal copying to three arms would otherwise own nine plans
            // they do not teach. Falls back to the copier only if the arm somehow
            // has no teacher on the offering, so the column is never invented.
            ownerId: offers.teacherId ?? p.userId,
          },
        })) as { id: string };
        await tx.subjectSyllabusItem.createMany({
          data: items.map((i) => ({
            schoolId: p.schoolId,
            syllabusId: created.id,
            week: i.week,
            topic: i.topic,
            objectives: i.objectives,
            resources: i.resources,
            // PLANNED, deliberately — see the note above.
          })),
        });
        copied.push({ classId: arm.id, className: arm.name, weeks: items.length });
      }

      await this.log(tx, p, "lms.syllabus.copy-to-arms", source.id, {
        subjectId: args.subjectId,
        termId: args.termId,
        copied: copied.length,
        skipped: skipped.length,
        weeks: items.length,
      });
      return { copied, skipped };
    });
  }

  /** The other arms of this class's stream. Same definition LmsService uses —
   *  same stage, year and stream — resolved here so this service does not take a
   *  dependency on that one just to ask which classes are siblings. */
  private async arms(tx: TenantTx, classId: string): Promise<{ siblings: Array<{ id: string; name: string }> }> {
    const source = (await tx.class.findFirst({
      where: { id: classId },
      select: { stage: true, level: true, stream: true, name: true },
    })) as { stage: string | null; level: number | null; stream: string | null; name: string } | null;
    if (!source) throw new NotFoundException("Class not found");
    if (!source.stage || source.level == null) {
      throw new BadRequestException("Set this class's stage and year before copying its plan to other arms.");
    }
    const siblings = (await tx.class.findMany({
      where: { id: { not: classId }, stage: source.stage, level: source.level, stream: source.stream },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    })) as Array<{ id: string; name: string }>;
    if (siblings.length === 0) throw new BadRequestException(`${source.name} has no other arms to copy to.`);
    return { siblings };
  }

  async setItemStatus(p: Principal, itemId: string, status: string) {
    if (!(ITEM_STATUSES as readonly string[]).includes(status)) {
      throw new BadRequestException(`Status must be one of ${ITEM_STATUSES.join(", ")}`);
    }
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const item = (await tx.subjectSyllabusItem.findFirst({
        where: { id: itemId },
        select: { id: true, syllabusId: true },
      })) as { id: string; syllabusId: string } | null;
      if (!item) throw new NotFoundException("Not found");
      const syl = (await tx.subjectSyllabus.findFirst({
        where: { id: item.syllabusId },
        select: { classId: true, subjectId: true },
      })) as { classId: string; subjectId: string } | null;
      if (!syl) throw new NotFoundException("Not found");
      await this.assertCanWrite(tx, p, syl.classId, syl.subjectId);
      await tx.subjectSyllabusItem.update({
        where: { id: itemId },
        data: { status, taughtAt: status === "TAUGHT" ? new Date() : null },
      });
      await this.log(tx, p, "lms.syllabus.item_status", itemId, { status });
      return { id: itemId, status };
    });
  }

  /** Remove a plan. Its weeks cascade — an item has no meaning without one. */
  async remove(p: Principal, syllabusId: string) {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const syl = (await tx.subjectSyllabus.findFirst({
        where: { id: syllabusId },
        select: { classId: true, subjectId: true },
      })) as { classId: string; subjectId: string } | null;
      if (!syl) throw new NotFoundException("Not found");
      await this.assertCanWrite(tx, p, syl.classId, syl.subjectId);
      await tx.subjectSyllabus.delete({ where: { id: syllabusId } });
      await this.log(tx, p, "lms.syllabus.delete", syllabusId, {});
      return { id: syllabusId };
    });
  }

  private async log(tx: TenantTx, p: Principal, action: string, entityId: string, metadata: Record<string, unknown>) {
    await this.audit.record(
      { actorId: p.userId, action, entity: "subject_syllabus", entityId, schoolId: p.schoolId, metadata },
      tx,
    );
  }
}
