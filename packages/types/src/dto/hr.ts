// HR response DTOs.

export interface EmployeeDto {
  id: string;
  userId: string;
  jobTitle: string;
  department: string | null;
  employmentType: string;
  startDate: Date;
  status: string;
  salaryMinor: number | null;
  tin: string | null;
  rsaPin: string | null;
  /** PROBATION | CONFIRMED — flips only via the employment maker-checker. */
  confirmationStatus: string;
  probationEndsAt: Date | null;
  gradeLevel: string | null;
  /** Fixed-term contract end (null = open-ended). */
  endDate: Date | null;
  /** Line manager's user id (reporting line), or null. */
  managerId: string | null;
  user: { name: string; email: string } | null;
}

/** One node of the org chart (the web nests by managerId). */
export interface OrgNodeDto {
  userId: string;
  name: string;
  jobTitle: string;
  department: string | null;
  gradeLevel: string | null;
  managerId: string | null;
}

export interface ChecklistItemDto {
  id: string;
  label: string;
  sequence: number;
  done: boolean;
  doneAt: Date | null;
}

export interface StaffChecklistDto {
  id: string;
  userId: string;
  userName: string | null;
  type: string;
  status: string;
  createdAt: Date;
  items: ChecklistItemDto[];
}

export interface StaffDocumentDto {
  id: string;
  userId: string;
  userName: string | null;
  kind: string;
  name: string;
  documentId: string | null;
  expiresAt: Date | null;
  daysUntilExpiry: number | null;
  /**
   * EXPIRING | EXPIRED | null, decided on the SCHOOL's day — the same day and
   * the same rule the nightly reminder sweep uses.
   *
   * Derived here rather than left to each screen to infer from a negative
   * `daysUntilExpiry`: the register rendered "expires {date} ({days}d)" for
   * everything, so a licence that lapsed a year ago read "expires 2024-06-01
   * (-400d)" — the future tense about something that has already happened,
   * styled identically to one expiring in 29 days.
   */
  expiryStage: "EXPIRING" | "EXPIRED" | null;
  reminderSentAt: Date | null;
  createdAt: Date;
}

export interface TrainingRecordDto {
  id: string;
  userId: string;
  userName: string | null;
  title: string;
  provider: string | null;
  status: string;
  completedAt: Date | null;
  expiresAt: Date | null;
  createdAt: Date;
}

export interface AppraisalDto {
  id: string;
  userId: string;
  userName: string | null;
  reviewerId: string;
  period: string;
  status: string;
  overallRating: number | null;
  summary: string | null;
  goals: string | null;
  acknowledgedAt: Date | null;
  createdAt: Date;
}

export interface DisciplinaryEntryDto {
  id: string;
  note: string;
  authorId: string;
  createdAt: Date;
}

export interface DisciplinaryCaseDto {
  id: string;
  userId: string;
  userName: string | null;
  title: string;
  category: string | null;
  severity: string;
  status: string;
  openedById: string;
  createdAt: Date;
  entries: DisciplinaryEntryDto[];
}

/** A staff member's own profile (self-service). Personal fields decrypted for them. */
export interface SelfProfileDto {
  jobTitle: string;
  department: string | null;
  phone: string | null;
  address: string | null;
  nextOfKin: string | null;
  nextOfKinPhone: string | null;
  bankName: string | null;
  bankAccount: string | null;
}

export interface LeaveTypeDto {
  id: string;
  name: string;
  daysPerYear: number;
  active: boolean;
}

export interface LeaveBalanceDto {
  id: string;
  leaveTypeId: string;
  leaveTypeName: string;
  year: number;
  entitledDays: number;
  usedDays: number;
  remainingDays: number;
}

export interface LeaveRequestDto {
  id: string;
  leaveTypeId: string;
  leaveTypeName: string | null;
  startDate: Date;
  endDate: Date;
  days: number;
  reason: string | null;
  status: string;
  workflowRequestId: string | null;
  attachmentDocId: string | null;
  user: { name: string } | null;
  createdAt: Date;
}

/**
 * One page of the school's leave register.
 *
 * The register used to return the 500 most recent requests, unfiltered and
 * unpaged. Leave is a payroll-relevant record — it decides balances, unpaid
 * days and who was covering whom — and a 60-staff school generates roughly that
 * many requests in a year, so its own history fell off the end. Measured on 800
 * requests: 500 returned, 300 unreachable by any means the product offered, and
 * a 621 KB page to read them in.
 */
export interface LeavePageDto {
  items: LeaveRequestDto[];
  /** Matching the filter, not the page. */
  total: number;
  page: number;
  pageSize: number;
}

export interface HrAnalyticsDto {
  headcount: {
    active: number;
    /** Employment RECORDS on the HR register. */
    total: number;
    /** Staff USER ACCOUNTS (any non-student/non-parent role) — may exceed `total`. */
    staffAccounts: number;
    /** Staff accounts with NO employment record yet (need HR completion). */
    unrecorded: number;
  };
  byDepartment: { department: string; count: number }[];
  byEmploymentType: { type: string; count: number }[];
  leave: { pendingRequests: number; approvedThisYear: number; daysTakenThisYear: number };
  payroll: { latestPeriod: string | null; totalNetMinor: number; payslipCount: number };
  documents: { expiringSoon: number };
  training: { planned: number; completed: number };
  disciplinary: { openCases: number };
  appraisals: { draft: number; submitted: number; acknowledged: number };
  /** v2: turnover & workforce-shape signals (aggregates only, no PII). */
  attrition: { exitsLast12m: number; ratePercent: number };
  tenure: { under1y: number; y1to3: number; y3to5: number; over5y: number };
  payrollTrend: { period: string; runType: string; totalNetMinor: number }[];
  attendanceThisMonth: { present: number; late: number; absent: number; flagged: number };
  loans: { active: number; outstandingMinor: number };
  lifecycle: { onProbation: number; contractsEnding60d: number };
}

export interface JobRequisitionDto {
  id: string;
  title: string;
  department: string | null;
  description: string | null;
  status: string;
  openings: number;
  applicantCount: number;
  createdAt: Date;
}

export interface ApplicantDto {
  id: string;
  requisitionId: string;
  name: string;
  email: string;
  phone: string | null;
  stage: string;
  notes: string | null;
  convertedUserId: string | null;
  /** Original filename of the uploaded CV (PDF), or null. */
  cvName: string | null;
  /** When the CV will be removed (`CV_RETENTION_MONTHS` after the candidate
   *  was turned down), or null while no rule removes it (hired / in pipeline). */
  cvRetainUntil: Date | null;
  /** Set once retention has removed the CV; `cvName` stays as the record. */
  cvRemovedAt: Date | null;
  createdAt: Date;
}

export interface SalaryChangeDto {
  id: string;
  employeeId: string;
  employeeName: string | null;
  oldSalaryMinor: number | null;
  newSalaryMinor: number | null;
  reason: string | null;
  effectiveDate: Date | null;
  /**
   * When the new figure actually reached the employee.
   *
   * NULL on an APPROVED row means the decision is made and the money has NOT
   * moved — the state a future `effectiveDate` creates, and the one the nightly
   * sweep closes on the day. Without it a screen cannot tell "approved, in
   * force" from "approved, waiting", which are different facts about somebody's
   * pay.
   */
  appliedAt: Date | null;
  status: string;
  requestedById: string;
  decidedById: string | null;
  decidedAt: Date | null;
  createdAt: Date;
}

export interface PayslipDto {
  id: string;
  userId: string;
  userName: string | null;
  grossMinor: number | null;
  deductionsMinor: number | null;
  netMinor: number | null;
}

/** WHO has a payslip in a run — no figures. The list a "download one person's
 *  slip" control needs; the full `PayrollRunDto` carries every salary. */
export interface PayslipNameDto {
  userId: string;
  userName: string | null;
}

export interface PayrollRunDto {
  id: string;
  periodYear: number;
  periodMonth: number;
  /** MONTHLY | THIRTEENTH | BONUS */
  runType: string;
  bonusPercent: number | null;
  status: string;
  totalGrossMinor: number;
  totalNetMinor: number;
  payslipCount: number;
  createdAt: Date;
  finalizedAt: Date | null;
  /**
   * THE TWO SIGNATURES ON THE LARGEST MONEY MOVEMENT A SCHOOL MAKES.
   *
   * Finalising a payroll run is maker-checker — the service refuses
   * `run.runById === p.userId` — and both halves were recorded and neither was
   * ever exposed. The DTO carried `createdAt` and `finalizedAt`, so a school
   * could see WHEN a run was raised and WHEN it was signed off, and never by
   * whom. Every sibling control names both people (invoice adjustments:
   * requestedById/approvedById; staff loans and exits: requestedById or
   * initiatedById + decidedById) — payroll was the one that named neither.
   *
   * Names, not just ids: the sibling DTOs expose bare ids and no screen renders
   * them, which is a record that exists and cannot be read.
   */
  runById: string;
  runByName: string;
  finalizedById: string | null;
  finalizedByName: string | null;
  payslips?: PayslipDto[];
}

/** A recurring allowance/deduction configured on an employee (integer kobo). */
export interface PayComponentDto {
  id: string;
  userId: string;
  kind: "ALLOWANCE" | "DEDUCTION";
  name: string;
  amountMinor: number;
  /** What payroll applies right now. */
  active: boolean;
  /** PENDING_ADD | ACTIVE | PENDING_REMOVAL — every add and removal is decided
   *  by a second person (never the requester, never the employee). */
  status: "PENDING_ADD" | "ACTIVE" | "PENDING_REMOVAL" | "REJECTED" | "REMOVED";
  /** Who asked for the pending change, so the screen can say "awaiting someone else". */
  requestedById: string | null;
  createdAt: Date;
}

/** A staff loan / salary advance (maker-checker; recovered through payroll). */
export interface StaffLoanDto {
  id: string;
  userId: string;
  userName: string | null;
  purpose: string;
  principalMinor: number;
  monthlyMinor: number;
  balanceMinor: number;
  status: "PENDING" | "ACTIVE" | "REJECTED" | "SETTLED";
  requestedById: string;
  decidedById: string | null;
  decidedAt: Date | null;
  comment: string | null;
  createdAt: Date;
  /** Recovery history (present on detail reads). NULL run = exit settlement. */
  repayments?: { payrollRunId: string | null; period: string; amountMinor: number; createdAt: Date }[];
}

/** One of MY payslips (staff self-service; FINALIZED runs only). */
export interface MyPayslipDto {
  runId: string;
  periodYear: number;
  periodMonth: number;
  grossMinor: number | null;
  netMinor: number | null;
  finalizedAt: Date | null;
}

/** One staff member's attendance mark for a day. */
export interface StaffAttendanceDto {
  id: string;
  userId: string;
  userName: string | null;
  date: Date;
  status: StaffAttendanceStatus;
  source: "ADMIN" | "SELF_KIOSK" | "BIOMETRIC" | "SYSTEM";
  /** First arrival scan of the school day. */
  clockInAt: Date | null;
  /**
   * Last departure scan, when there is one. NULL means nobody recorded a
   * departure — a real and common state, distinct from a zero-length day, so no
   * screen should render it as "0 hours".
   */
  clockOutAt: Date | null;
  /**
   * Minutes between the two, or null when the day is still open. Computed on the
   * server so that a school, a payslip and a report cannot each do the
   * subtraction slightly differently.
   */
  minutesOnSite: number | null;
  /** Anomaly SIGNAL (off-site IP etc.) for human review — never auto-punitive. */
  flagged: boolean;
  note: string | null;
}

/**
 * ON_LEAVE is not a kind of absence, which is why it is its own status: an
 * authorised absence and a no-show were the same "unmarked" state, and marking
 * somebody ABSENT counted their approved leave against them.
 */
export type StaffAttendanceStatus = "PRESENT" | "LATE" | "ABSENT" | "ON_LEAVE";

/** One month of a person's attendance, compiled in SQL. */
export interface StaffAttendanceMonthDto {
  /** "2026-08" — the school's month, sortable and safe to use as a key. */
  month: string;
  present: number;
  late: number;
  absent: number;
  onLeave: number;
  /** Off-site or otherwise anomalous clock-ins — a SIGNAL for review, never a penalty. */
  flagged: number;
  /**
   * Days that were clocked into and never closed. NOT an absence and NOT a
   * failure: it is the number somebody should ask about, and folding it into
   * either of the others would hide it.
   */
  openSpans: number;
  /** Summed across the days that HAVE both ends; null when none do. */
  minutesOnSite: number | null;
}

/**
 * One member of staff's attendance record.
 *
 * The months are COMPILED IN SQL over the whole history and paged, so this costs
 * the same for somebody in their eighth year as in their first: a per-day read
 * is O(how long they have worked here), which is the shape that degrades
 * invisibly and only in production.
 *
 * `days` is the chosen month only — bounded by the calendar at 31 rows — so the
 * detail a reader actually opens is never a growing list.
 */
export interface StaffAttendanceHistoryDto {
  userId: string;
  userName: string | null;
  months: StaffAttendanceMonthDto[];
  /** Months the person has ANY record for — so a page can say what it is not showing. */
  totalMonths: number;
  page: number;
  pageSize: number;
  /** The month `days` covers ("2026-08"), and its day rows. */
  month: string | null;
  days: StaffAttendanceDto[];
}

/** The day's register: every active employee with their mark (or none yet). */
export interface AttendanceRegisterDto {
  date: string;
  rows: { userId: string; userName: string; mark: StaffAttendanceDto | null }[];
}

/** Per-staff monthly roll-up. */
export interface AttendanceSummaryDto {
  year: number;
  month: number;
  rows: { userId: string; userName: string; present: number; late: number; absent: number; flagged: number }[];
}

/** Kiosk config as shown to HR (the TOTP secret NEVER leaves the server). */
export interface KioskConfigDto {
  enabled: boolean;
  allowedIps: string | null;
  windowStart: string;
  windowEnd: string;
  lateAfter: string;
}

/** The rotating gate-display code. */
export interface KioskCodeDto {
  code: string;
  secondsRemaining: number;
}

/**
 * The kiosk display's OFFLINE schedule: the codes for the next
 * KIOSK_OFFLINE_HOURS, so a display whose connection drops keeps showing the
 * right code. `codes[i]` is valid from `fromMs + i * stepSeconds * 1000`. Held
 * in the display's MEMORY only (never stored), refreshed while online.
 */
export interface KioskCodeScheduleDto {
  stepSeconds: number;
  fromMs: number;
  codes: string[];
}
export const KIOSK_OFFLINE_HOURS = 8;

/** A dated duty-roster assignment (gate duty, night watch, weekend supervision). */
export interface DutyAssignmentDto {
  id: string;
  userId: string;
  userName: string | null;
  date: Date;
  title: string;
  startTime: string;
  endTime: string;
  note: string | null;
  createdAt: Date;
}

/** An employment lifecycle change (confirmation / promotion / renewal) —
 *  maker-checker; each row is the append-only employment history. */
export interface EmploymentChangeDto {
  id: string;
  userId: string;
  userName: string | null;
  type: "CONFIRMATION" | "PROMOTION" | "RENEWAL";
  newJobTitle: string | null;
  newGradeLevel: string | null;
  newEndDate: Date | null;
  reason: string | null;
  status: "PENDING" | "APPROVED" | "REJECTED";
  requestedById: string;
  decidedById: string | null;
  decidedAt: Date | null;
  createdAt: Date;
}

/** A staff exit with its decrypted settlement (maker-checker; permanent record). */
export interface StaffExitDto {
  id: string;
  userId: string;
  userName: string | null;
  type: "RESIGNATION" | "TERMINATION" | "RETIREMENT";
  lastWorkingDay: Date;
  reason: string | null;
  settlement: import("../payroll").FinalSettlement;
  status: "PENDING" | "APPROVED" | "REJECTED";
  initiatedById: string;
  decidedById: string | null;
  decidedAt: Date | null;
  createdAt: Date;
}

/**
 * ONE DUTY a departing member of staff still holds.
 *
 * `count` rather than a list of every row: a teacher leaving mid-year holds
 * thirty subject assignments, and thirty lines of detail is a wall nobody reads.
 * The count says how big the job is; `detail` names enough of it to start.
 */
export interface OpenDutyDto {
  /** Stable key, so the web can order and label without parsing prose. */
  kind:
    | "CLASS_TEACHER"
    | "SUBJECT_TEACHER"
    | "TIMETABLED_LESSON"
    | "COVER"
    | "INVIGILATION"
    | "TASK"
    | "DISCIPLINE_CASE"
    | "MEETING_SLOT"
    | "HOSTEL"
    | "VEHICLE"
    | "APPRAISAL_REVIEWER"
    | "QUESTION_BANK";
  label: string;
  count: number;
  /** A few examples, for a handover conversation. Never the whole set. */
  detail: string[];
  /**
   * Whether this duty falls due AFTER they have gone.
   *
   * A cover lesson next Tuesday and an exam they are rostered to invigilate are
   * a different kind of problem from a class list that needs tidying: somebody
   * has to be standing in a room. The screen leads with these.
   */
  dated: boolean;
}

/** Everything one person would leave behind, newest concern first. */
export interface StaffHandoverDto {
  userId: string;
  userName: string | null;
  duties: OpenDutyDto[];
  total: number;
}

/**
 * One statutory schedule the school's country files, for the payroll screen.
 *
 * The screen used to hard-code Nigeria's three (PAYE, Pension, NHF), so a
 * British school was offered a National Housing Fund export and no National
 * Insurance one — while its payslips computed NI all along.
 */
export interface RemittanceScheduleDto {
  key: string;
  label: string;
}
