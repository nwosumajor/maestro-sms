// Parent portal — the consolidated per-child overview. Everything here is
// scoped through ParentChild (a parent only ever receives their OWN children)
// and contains only guardian-appropriate information: published grades,
// attendance counts, discipline complaints ABOUT the child, assigned tasks,
// and the family's outstanding fees. No drafts, no raw integrity telemetry.

import type { PupilFeeCurrencySummary } from "../pupil-fee-summary";

export interface ChildAttendanceSummaryDto {
  present: number;
  absent: number;
  late: number;
  excused: number;
  total: number;
  /** Present+late as a % of taken registers (null when nothing taken yet). */
  pct: number | null;
  /** Registers this child was on the roll for with NO mark — beside the rate,
   *  never inside it. */
  unrecorded: number;
  /** The window these figures cover: the CURRENT term, as on the report card and
   *  the attendance page. Both null = no term configured, so ALL history. */
  from: string | null;
  to: string | null;
}

export interface ChildGradesSummaryDto {
  sessionId: string;
  sessionName: string;
  /** Average of PUBLISHED weighted totals per term, in term order. */
  termAverages: { termId: string; termName: string; average: number | null }[];
  sessionAverage: number | null;
}

export interface ChildDisciplineItemDto {
  id: string;
  subject: string;
  status: string;
  createdAt: Date;
}

export interface ChildTaskItemDto {
  id: string;
  title: string;
  /** The child's own assignment status (ASSIGNED | IN_PROGRESS | DONE …). */
  assignmentStatus: string;
  dueAt: Date | null;
}

export interface ChildOverviewDto {
  studentId: string;
  studentName: string;
  className: string | null;
  /**
   * WHETHER THIS CHILD HAS LEFT, and when.
   *
   * A departed pupil has no ACTIVE enrolment, so `className` goes null — which
   * is exactly what a pupil whose class was never set looks like. Measured live
   * on a real exit: the family page showed the child with a blank class and no
   * way to tell the two apart, and the school's own record said they had gone.
   *
   * Null `exitedAt` means the child is on roll. The guardian LINK is retained
   * deliberately — a leaver keeps their guardians, and the family still needs
   * their invoices, documents and report cards — so the page has to say which,
   * or it quietly presents a former pupil as a current one.
   */
  exitedAt: Date | null;
  attendance: ChildAttendanceSummaryDto;
  /** Null until the school has a current session / published results. */
  grades: ChildGradesSummaryDto | null;
  discipline: ChildDisciplineItemDto[];
  tasks: ChildTaskItemDto[];
  /**
   * Per CURRENCY — the same rule as the parent's fees page
   * (`summarisePupilFees`). It used to be one number summed across a child's
   * bills whatever their currency, with "paid" taken from the payments that
   * name each bill, so a bill paid by a payment spread across several read as
   * unpaid.
   */
  fees: { currencies: PupilFeeCurrencySummary[] };
}

export interface FamilyOverviewDto {
  children: ChildOverviewDto[];
}
