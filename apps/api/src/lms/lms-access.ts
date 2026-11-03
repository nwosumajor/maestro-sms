// =============================================================================
// Who may open a piece of LMS content, and when — the rules written ONCE.
// =============================================================================
// Scheduled release, work for some pupils only and unlock-in-order each answer
// the same question ("may this pupil open this, now?"), and that question is
// asked at a dozen doors: the class list, the to-do feed, the item, its file,
// its video, its forum, a quiz attempt, a submission, mark-complete, the
// guardian's view, the reminder sweep, the publish notice, progress and the
// gradebook. Each door spelling it for itself is how this repo's guards end up
// right at four doors of seven, so the predicates live here and every door
// calls them.
// =============================================================================
import type { LmsContentType } from "@sms/types";

/** The fields of a content row these rules read. */
export interface AccessRow {
  id: string;
  type: string;
  status: string;
  publishAt: Date | null;
  audienceStudentIds: string[];
  moduleId: string | null;
  moduleOrder: number;
  createdAt: Date;
  title: string;
}

/**
 * Prisma `where` for "released by now". A null publishAt is released at
 * approval (every row before scheduling existed); a past one has been reached.
 * Read-time, so release never waits on the sweep that sends the NOTICE.
 */
export function releasedWhere(now: Date): Record<string, unknown> {
  return { OR: [{ publishAt: null }, { publishAt: { lte: now } }] };
}

/**
 * Prisma `where` for "set for one of these pupils". An EMPTY audience is the
 * whole class. A guardian passes every child they have, so work set for one of
 * them is visible to the parent and work set for a classmate is not.
 */
export function audienceWhere(studentIds: string[]): Record<string, unknown> {
  return {
    OR: [
      { audienceStudentIds: { isEmpty: true } },
      ...(studentIds.length ? [{ audienceStudentIds: { hasSome: studentIds } }] : []),
    ],
  };
}

export function isReleased(row: Pick<AccessRow, "publishAt">, now: Date): boolean {
  return !row.publishAt || row.publishAt.getTime() <= now.getTime();
}

export function isSetFor(row: Pick<AccessRow, "audienceStudentIds">, studentIds: string[]): boolean {
  const aud = row.audienceStudentIds ?? [];
  return aud.length === 0 || studentIds.some((s) => aud.includes(s));
}

/** Of a class's pupils, the ones this item is set for. */
export function audienceOf(row: Pick<AccessRow, "audienceStudentIds">, classPupils: string[]): string[] {
  const aud = row.audienceStudentIds ?? [];
  if (aud.length === 0) return classPupils;
  const set = new Set(aud);
  return classPupils.filter((s) => set.has(s));
}

/**
 * THE DUE INSTANT, derived from the body — an assignment's deadline, a quiz's
 * closing time. Every writer of a body calls this so the `dueAt` column can
 * never disagree with the body it summarises. An unparseable date is null,
 * never "now" (JS would happily make `new Date("soon")` an Invalid Date that
 * compares false to everything and reminds nobody).
 */
export function dueAtOf(type: LmsContentType | string, body: unknown): Date | null {
  const raw =
    type === "ASSIGNMENT"
      ? (body as { dueAt?: unknown } | null)?.dueAt
      : type === "QUIZ"
        ? (body as { quiz?: { closesAt?: unknown } } | null)?.quiz?.closesAt
        : undefined;
  if (typeof raw !== "string" || !raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** What a pupil has done, as the unlock rule counts it. */
export interface PupilEvidence {
  /** Items marked complete. */
  completed: Set<string>;
  /** Best quiz percent per quiz (any attempt present → a number). */
  quizBestPercent: Map<string, number>;
  /** Assignments with a submission (any status). */
  submitted: Set<string>;
}

/**
 * Is this item DONE for the purpose of unlocking the next one?
 *
 * A quiz needs an attempt (at the module's pass mark, if it sets one); an
 * assignment needs a submission; anything else needs "mark complete". A quiz a
 * pupil merely ticked "complete" without attempting is NOT done — ticking a box
 * is not sitting the quiz.
 */
export function isDoneForSequence(item: Pick<AccessRow, "id" | "type">, ev: PupilEvidence, passPercent: number | null): boolean {
  if (item.type === "QUIZ") {
    const best = ev.quizBestPercent.get(item.id);
    if (best === undefined) return false;
    return passPercent === null ? true : best >= passPercent;
  }
  if (item.type === "ASSIGNMENT") return ev.submitted.has(item.id);
  return ev.completed.has(item.id);
}

/** Total order inside a module: position, then creation, then id. */
export function moduleSort<T extends Pick<AccessRow, "moduleOrder" | "createdAt" | "id">>(a: T, b: T): number {
  return a.moduleOrder - b.moduleOrder || a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id);
}

/**
 * Why each item in a SEQUENTIAL module is locked for this pupil.
 *
 * `items` are the module's items THIS PUPIL CAN SEE (published, released, set
 * for them, a subject they take). Only those count as "earlier": an item set
 * for a classmate, or not yet released, must not lock a pupil out for ever
 * behind work they were never given. The first unfinished earlier item is the
 * one named, because "finish X first" is the instruction a pupil can act on.
 */
export function lockReasons(
  items: Array<Pick<AccessRow, "id" | "type" | "title" | "moduleOrder" | "createdAt">>,
  ev: PupilEvidence,
  passPercent: number | null,
): Map<string, string> {
  const out = new Map<string, string>();
  const ordered = [...items].sort(moduleSort);
  let blocker: (typeof ordered)[number] | null = null;
  for (const item of ordered) {
    if (blocker) {
      out.set(
        item.id,
        blocker.type === "QUIZ" && passPercent !== null
          ? `Score at least ${passPercent}% on “${blocker.title}” first.`
          : `Finish “${blocker.title}” first.`,
      );
      continue;
    }
    if (!isDoneForSequence(item, ev, passPercent)) blocker = item;
  }
  return out;
}
