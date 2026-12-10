// Role-scoped analytics overview response DTO.

/** The window an overview was computed over, echoed back so the page can SAY what
 *  it is showing. A figure with no stated period is the one people misquote. */
export interface AnalyticsPeriodDto {
  from: string;
  to: string;
  /** Human label: the term's name, or "Last 30 days" / an explicit range. */
  label: string;
  /** The term this window came from, when it came from one. */
  termId: string | null;
}

export interface AnalyticsOverviewDto {
  scope: "school" | "family";
  /** Always present: what period these numbers cover. */
  period?: AnalyticsPeriodDto;
  attendance?: {
    PRESENT: number;
    ABSENT: number;
    LATE: number;
    EXCUSED: number;
    total: number;
    ratePct: number | null;
  };
  /**
   * Fees, in the SCHOOL's own currency, with every other currency beside it.
   *
   * The top-level figures used to be an ungrouped SUM over every billable
   * invoice, so a school billing USD alongside its local currency had cents
   * added to its kobo — and the KPI card rendering them called bare `money()`,
   * which labels every school's total in naira. (The chart directly beneath it
   * had already been fixed to use the school's currency; the card above it had
   * not, which is how one page came to disagree with itself.)
   */
  fees?: {
    /** The school's own currency: what the four figures below are denominated in. */
    currency: string;
    invoicedMinor: number;
    collectedMinor: number;
    outstandingMinor: number;
    invoices: number;
    /** Every currency the billable set holds, the school's own first. */
    byCurrency: Array<{
      currency: string;
      invoicedMinor: number;
      collectedMinor: number;
      outstandingMinor: number;
      invoices: number;
    }>;
  };
  /** Published-grade distribution by band (A≥70 · B 60–69 · C 50–59 · D 45–49 · F<45). */
  /**
   * The distribution over the SCHOOL'S OWN grade scale — one entry per band it
   * defines, in its order. Was a fixed A/B/C/D/F, which had no E band (so marks
   * of 40-44 were shown as failing while the report card graded them E) and
   * ignored a school that had chosen WAEC, plus-grades, Cambridge or US.
   *
   * NOTE: these are ASSIGNMENT grades (Grade.score/maxScore), not term subject
   * results — a different measure from the letter on a report card, banded on
   * the same scale so the two are at least directly comparable.
   */
  grades?: {
    bands: Array<{ grade: string; count: number }>;
    graded: number;
    averagePct: number | null;
  };
  /** Student-body demographics from profiles (staff, school-wide). Each categorical
   *  profile parameter is a {value → count} map ready to chart. */
  demographics?: {
    profiled: number;
    gender: Record<string, number>;
    ageBand: Record<string, number>;
    state: Record<string, number>;
  };
  operations?: {
    students?: number;
    classes?: number;
    pendingApprovals?: number;
    integritySignals?: number;
  };
}

/** Home-page tile counts. Each one is a COUNT in Postgres over the caller's own
 *  scope — the dashboard used to fetch whole lists and count them in the browser,
 *  which also made the approvals figure under-report past the list cap. */
export interface DashboardSummaryDto {
  pendingApprovals: number;
  classes: number;
  unreadNotifications: number;
  /**
   * Maker-checker queues that live OUTSIDE the workflow engine, so
   * `pendingApprovals` never counted them: parent onboarding, student import
   * and class promotion each keep their own batch table. Only the queues the
   * caller may APPROVE are present, and each counts only batches somebody ELSE
   * raised — the maker cannot approve their own, so it is not waiting on them.
   */
  pendingReviews: DashboardReviewQueueDto[];
}

export type DashboardReviewQueueKind = "PARENT_ONBOARDING" | "STUDENT_IMPORT" | "CLASS_PROMOTION";

export interface DashboardReviewQueueDto {
  kind: DashboardReviewQueueKind;
  /** Batches waiting for a second person. */
  count: number;
  /** When the OLDEST of them was raised — how long somebody has been waiting. */
  oldestAt: Date | null;
}
