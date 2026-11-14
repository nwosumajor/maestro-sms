// =============================================================================
// Timed assessments — when a paper's time is up, and what closes it
// =============================================================================
// A timed assessment has a firm deadline per pupil. Until this existed, a pupil
// who had not pressed Submit when it passed had handed in NOTHING, though every
// word they wrote had been autosaved: the work was on the server and counted
// for nothing.
//
// The rule: once the deadline (plus a short grace) has passed, the SERVER hands
// in what was saved. Not the browser — a browser only acts if the tab is open,
// the device awake and the network up at that second, and the pupil whose
// laptop died is the one who most needs it.
//
// THERE IS NO SWEEP, deliberately, and for the reason the CBT hall has none: a
// closed paper matters only when somebody LOOKS at it. So it is closed at every
// door that opens ONE assessment's papers or writes to one — the pupil's own
// four, the teacher's submission list, the report and the grade — by this ONE
// function, and a paper nobody has opened since is closed the moment anybody
// does. The assessment INDEX is not such a door: it runs on the read-only
// replica, and it shows a count of papers, not their state. `submittedAt` is the DEADLINE, not the time of that
// read, so the record does not depend on who looked first.
//
// GOLDEN RULE #8: this hands work in. It never marks it. A person grades a
// written answer; a blank one is a blank submission for them to see.
// =============================================================================

import { SUBMIT_GRACE_MS } from "../common/exam-grace";
import { SYSTEM_ACTOR_ID } from "../billing/billing.constants";
import type { AuditLogService, TenantTx } from "./integrity.foundation";

type Timing = { timed: boolean; durationMinutes: number | null; closesAt: Date | null };

/** The most extra time a pupil can be given: the paper's length again. The
 *  boundary schema and a CHECK constraint hold the same figure. */
export const MAX_EXTRA_TIME_PERCENT = 100;

/**
 * Is this ACTUALLY a timed exam — flagged timed AND given something that ends
 * it? Creation refuses the flag alone, but rows saved before that exist, and
 * for those the deadline is the instant of Start. They are taken as what they
 * are: an assessment with no time limit.
 */
export function isTimedExam(a: Timing): boolean {
  return a.timed && (a.durationMinutes != null || a.closesAt != null);
}

/**
 * The firm deadline: startedAt + duration, capped at the window's close — and
 * for a pupil with an EXTRA-TIME accommodation, both of those moved later by
 * the same amount.
 *
 * BOTH, or the accommodation is worth nothing exactly when it matters: a class
 * that starts when the window opens finishes when it closes, so extra time
 * added to the duration alone would be cut off by the cap. The extra is a
 * percentage of the paper's own length; a paper with a closing time and no
 * duration is as long as the time this pupil had from their start to the close.
 */
export function examDeadline(startedAt: Date, durationMinutes: number | null, closesAt: Date | null, extraPercent = 0): Date {
  const pct = Math.min(Math.max(extraPercent, 0), MAX_EXTRA_TIME_PERCENT) / 100;
  const lengthMs = durationMinutes ? durationMinutes * 60_000 : closesAt ? Math.max(0, closesAt.getTime() - startedAt.getTime()) : 0;
  const extraMs = Math.round(lengthMs * pct);
  const byDuration = durationMinutes ? startedAt.getTime() + durationMinutes * 60_000 + extraMs : null;
  const byClose = closesAt ? closesAt.getTime() + extraMs : null;
  const candidates = [byDuration, byClose].filter((d): d is number => d != null);
  return candidates.length ? new Date(Math.min(...candidates)) : startedAt;
}

/** Past the deadline AND its grace: nothing more is accepted from the pupil. */
export function isTimeUp(startedAt: Date, a: Timing, now: Date, extraPercent = 0): boolean {
  return now.getTime() > examDeadline(startedAt, a.durationMinutes, a.closesAt, extraPercent).getTime() + SUBMIT_GRACE_MS;
}

type Accommodation = { studentId: string; assessmentId: string | null; extraTimePercent: number; monitoringExempt: boolean };

/**
 * A pupil's ACTIVE accommodations for these assessments — theirs for the one
 * paper, and theirs for every paper. One read for any number of pupils, so the
 * teacher's door does not ask once per paper.
 */
export async function activeAccommodations(tx: TenantTx, studentIds: string[], assessmentIds: string[]): Promise<Accommodation[]> {
  if (studentIds.length === 0) return [];
  return tx.studentIntegrityExemption.findMany({
    where: { studentId: { in: studentIds }, revokedAt: null, OR: [{ assessmentId: { in: assessmentIds } }, { assessmentId: null }] },
    select: { studentId: true, assessmentId: true, extraTimePercent: true, monitoringExempt: true },
  });
}

/** The extra time ONE pupil has on ONE paper: the most generous that applies. */
export function extraTimeFor(rows: Accommodation[], studentId: string, assessmentId: string): number {
  return rows
    .filter((r) => r.studentId === studentId && (r.assessmentId === null || r.assessmentId === assessmentId))
    .reduce((most, r) => Math.max(most, r.extraTimePercent), 0);
}

/** What a pupil is told when the server closed their paper for them. */
export const TIME_UP_MESSAGE = "Time is up — the work you had saved was handed in as it stood.";

/**
 * Hand in every STARTED, still-open paper among `where` whose time is up.
 *
 * Returns the ids it closed. Cheap when there is nothing to do, which is almost
 * always: one indexed read that returns no rows. A paper never started is not a
 * paper and is left alone — "did not sit" must stay distinct from "sat and
 * wrote nothing".
 *
 * RACE-SAFE: the close is an `updateMany` on `status = IN_PROGRESS`, so a pupil
 * submitting inside their grace and a teacher opening the list at the same
 * moment cannot both win; the loser matches nothing and writes no audit row.
 */
export async function closeOverdueSubmissions(
  tx: TenantTx,
  audit: AuditLogService,
  schoolId: string,
  where: { id?: string; assessmentId?: string | { in: string[] } },
  now: Date = new Date(),
): Promise<string[]> {
  const open = await tx.submission.findMany({
    where: { ...where, status: "IN_PROGRESS", startedAt: { not: null } },
    select: { id: true, assessmentId: true, studentId: true, startedAt: true },
  });
  if (open.length === 0) return [];
  const assessments = await tx.assessment.findMany({
    where: { id: { in: [...new Set(open.map((s) => s.assessmentId))] }, timed: true },
    select: { id: true, timed: true, durationMinutes: true, closesAt: true },
  });
  const timing = new Map(assessments.map((a) => [a.id, a]));
  // A pupil with extra time is NOT overdue when the rest of the class is. Read
  // before anything is closed: closing one early is the failure this exists to
  // prevent, and it cannot be undone by the pupil.
  const accommodations = await activeAccommodations(tx, [...new Set(open.map((s) => s.studentId))], assessments.map((a) => a.id));
  const closed: string[] = [];
  for (const s of open) {
    const a = timing.get(s.assessmentId);
    const extra = extraTimeFor(accommodations, s.studentId, s.assessmentId);
    if (!a || !s.startedAt || !isTimedExam(a) || !isTimeUp(s.startedAt, a, now, extra)) continue;
    const deadline = examDeadline(s.startedAt, a.durationMinutes, a.closesAt, extra);
    const won = await tx.submission.updateMany({
      where: { id: s.id, status: "IN_PROGRESS" },
      data: { status: "SUBMITTED", submittedAt: deadline, closedAtDeadline: true },
    });
    if (won.count !== 1) continue;
    closed.push(s.id);
    // The SYSTEM closed it, whoever's request happened to be the one that
    // looked: naming that reader as the actor would say a teacher (or a
    // classmate's list view) handed in a pupil's exam.
    await audit.record(
      { actorId: SYSTEM_ACTOR_ID, action: "integrity.submission.timeup", entity: "submission", entityId: s.id, schoolId, metadata: { deadline: deadline.toISOString(), extraTimePercent: extra } },
      tx,
    );
  }
  return closed;
}
