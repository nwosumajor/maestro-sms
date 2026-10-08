// LMS / Classes + Workflow-summary response DTOs.

export interface ClassDto {
  id: string;
  name: string;
  level: number | null;
  nextClassId: string | null;
  supervisorId: string | null;
}

/**
 * A class with the figures somebody actually manages it by.
 *
 * The classes page used to render a name and the class's raw UUID, which told a
 * head of school nothing: not how many children are in it, not who is responsible
 * for it, not whether it is over capacity. Every count here is produced by a
 * grouped query over all classes at once — never one query per card.
 */
export interface ClassOverviewDto {
  id: string;
  name: string;
  code: string | null;
  level: number | null;
  /** The class pupils promote INTO; null = terminal. Carried so the page can drive
   *  its admin panels from this one response instead of also fetching /classes/mine. */
  nextClassId: string | null;
  /** Named form teacher — the person accountable for the class. */
  supervisorId: string | null;
  supervisorName: string | null;
  /** ACTIVE enrolments only: a promoted or withdrawn pupil is not in the room. */
  students: number;
  /** Max ACTIVE enrolments, or null when the school has not set one. */
  capacity: number | null;
  /**
   * The class's BASE room — "SS1A stays in Hall A".
   *
   * Carried here because a field that can be SET and never SEEN is not a
   * feature: it was written by three paths and read only by its own uniqueness
   * guard, so a school could assign every class a room and find it nowhere on
   * screen. Distinct from the per-subject room pin (Chemistry -> the lab).
   */
  homeRoomId: string | null;
  homeRoomName: string | null;
  /** Assigned class teachers (not counting subject-only teachers). */
  teachers: number;
  /** Distinct subject offerings defined for the class. */
  subjects: number;
  /**
   * WHO TEACHES WHAT, on the list itself.
   *
   * The overview previously carried only counts ("3 teachers · 5 subjects"),
   * so answering "who takes SS3 Science A for Physics?" meant opening each
   * class in turn. These come from the same query that produces the count —
   * one read for the whole page, never one per class.
   */
  subjectTeachers: Array<{ subjectId: string; subjectName: string; teacherId: string; teacherName: string }>;
  /** Structured identity, so the list can be GROUPED rather than sorted by a
   *  name string that only looks ordered. */
  stage: string | null;
  stream: string | null;
  arm: string | null;
}

/** A subject in the school's catalog. */
export interface SubjectDto {
  id: string;
  name: string;
  code: string | null;
}

/** A class's subject offering with its assigned teacher. */
export interface ClassSubjectDto {
  id: string;
  subjectId: string;
  subjectName: string;
  teacherId: string;
  teacherName: string;
  /** CSP timetable quota: lessons per week this offering receives. */
  lessonsPerWeek: number;
  /** Fixed room for this offering (null = assigned manually / none). */
  preferredRoomId: string | null;
}

/** Member-facing class info (parent/student/teacher view). No classmate roster. */
export interface ClassInfoDto {
  id: string;
  name: string;
  supervisorName: string | null;
  subjects: { subjectName: string; teacherName: string }[];
}

/** Promotion eligibility SIGNAL per student (never a verdict — Golden Rule #8). */
export interface ClassEligibilityDto {
  studentId: string;
  name: string;
  /** Average published score as a percentage, or null if ungraded. */
  averageScore: number | null;
  /** Attendance percentage, or null if no records. */
  attendancePercent: number | null;
}

/**
 * Per-student end-of-session outcome. The decision is ALWAYS a human's — the
 * eligibility figures are signals for the reviewer, never an automatic verdict
 * (Golden Rule #8). PROMOTE moves the student to the batch target (or graduates
 * them when there is none); RETAIN leaves them in the present class untouched;
 * DEMOTE moves them to an explicitly chosen lower class.
 */
export const PROMOTION_OUTCOMES = {
  PROMOTE: "PROMOTE",
  RETAIN: "RETAIN",
  DEMOTE: "DEMOTE",
} as const;
export type PromotionOutcome = (typeof PROMOTION_OUTCOMES)[keyof typeof PROMOTION_OUTCOMES];

/** One student's staged outcome within a promotion batch. */
export interface PromotionDecisionDto {
  studentId: string;
  outcome: PromotionOutcome;
  /** Required for DEMOTE — the class the student moves down into. */
  targetClassId?: string | null;
  /** Resolved on read for display; ignored on write. */
  targetClassName?: string | null;
  /** Free-text justification captured at stage time (shown to the approver). */
  note?: string | null;
}

/** A staged end-of-session promotion batch (maker-checker). */
export interface PromotionBatchDto {
  id: string;
  sourceClassId: string;
  sourceClassName: string;
  targetClassId: string | null;
  targetClassName: string | null;
  studentCount: number;
  status: string;
  initiatedById: string;
  reviewedById: string | null;
  reviewNote: string | null;
  createdAt: Date;
  /** Per-student outcomes. Empty for legacy batches (all students promoted). */
  decisions: PromotionDecisionDto[];
  /** Counts by outcome, so a reviewer sees the shape of the batch at a glance. */
  promoteCount: number;
  retainCount: number;
  demoteCount: number;
}

/** Compact workflow row used on the dashboard. */
export interface WorkflowSummaryDto {
  id: string;
  state: string;
}

/** Workflow row in the approvals inbox. */
export interface WorkflowInboxItemDto {
  id: string;
  type: string;
  title: string;
  state: string;
  initiatorId: string;
  createdAt: Date;
  /** Multi-stage progress (0/0 for a single-stage request). */
  currentStage: number;
  stageCount: number;
  /** Label of the stage currently awaiting approval (null when not staged/terminal). */
  stageLabel: string | null;
  /** A one-line, service-written summary of what is being approved — the facts
   *  an approver would otherwise have to go and look up. Never the raw payload. */
  summary: string | null;
  /** Whether THIS caller can decide THIS request right now.
   *
   *  The list is the whole tenant's register, by design — leadership can see
   *  what is in flight. But the UI offered Approve / Reject / Request revision
   *  on every pending row to anyone holding the GENERIC `workflow.review`,
   *  while the engine decides by the CURRENT STAGE's granular permission, by
   *  whether you are the initiator, by whether you already acted on an earlier
   *  stage, and by whether the stage is routed to somebody else. So the buttons
   *  were an invitation to a 403.
   *
   *  Computed on the server because only the server knows all four — and knows
   *  about an elevation grant, which is not derivable from the caller's roles. */
  awaitingMe: boolean;
  /**
   * Nobody can move this request.
   *
   * Its current stage's permission is held by nobody at the school — or only by
   * the person who raised it, which separation of duties makes the same thing.
   * Raising such a request is refused now, but a school that LOSES its only head
   * teacher strands everything already sitting at that stage, and the applicant
   * goes on seeing "pending" with nothing anywhere to say otherwise.
   */
  stalled: boolean;
  /**
   * Where to SEE what is being decided — the lesson, the exam, the marks — or
   * null for a type with nothing to open. An approver deciding on a title alone
   * is guessing; computed by `workflowSubjectHref`, one rule for every reader.
   */
  link: string | null;
  /** How many files the initiator attached — counted in one batched query. */
  attachmentCount: number;
}


/**
 * ONE DECIDED STAGE of a multi-stage approval.
 *
 * `viaElevation` is the field this whole DTO exists for. The engine has always
 * recorded it — "the trail should show that a stand-in decided it, not merely
 * who", says the comment where it is written — into a JSON column that nothing
 * read. A stage approved under a temporary grant looked exactly like one
 * approved by the person who holds that authority every day.
 */
export interface WorkflowApprovalDto {
  stageKey: string;
  stageLabel: string;
  approverId: string;
  approverName: string;
  at: Date;
  /** The approver held this stage's permission through an elevation grant, not
   *  their role. */
  viaElevation: boolean;
  /** SHA-256 of each attachment present when this stage was decided — so the
   *  record names the documents the approver approved, not merely that they
   *  approved. Empty for a request with no files (or decided before files
   *  existed). */
  attachmentHashes: string[];
}

/**
 * A file the initiator attached to an approval request.
 *
 * `contentType` is what the SERVER found the bytes to be (PDF / JPEG / PNG),
 * never the uploader's claim; `sha256` is what an approval records.
 */
export interface WorkflowAttachmentDto {
  id: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  uploadedByName: string;
  createdAt: Date;
  /** When the 6-year retention sweep removed the bytes; null while held. The
   *  name and hash remain so the decision still names the file. */
  removedAt: Date | null;
}

/** Where to PUT an attachment's bytes, and the key to confirm afterwards. */
export interface WorkflowAttachmentPresignDto {
  url: string;
  key: string;
}

/** One entry of the immutable WorkflowAuditLog. */
export interface WorkflowTrailEntryDto {
  at: Date;
  actorName: string | null;
  /**
   * NULL on the row every request has — the one written when it was created,
   * which had no previous state. `workflow_audit_log.oldState` is nullable and
   * always has been; this said `string`, the wire said null, and nothing checks
   * (`apiGet<T>` asserts a shape, it never verifies one). The approval-history
   * component trusted the type, called `.replace()` on it, and threw — taking
   * the whole page down through the error boundary.
   */
  oldState: string | null;
  newState: string;
  comments: string | null;
}

/**
 * The whole story of one approval request.
 *
 * `GET /workflows/:id` has always returned the request and its immutable trail,
 * and NO PAGE CALLED IT. So a school could see that a leave request, a salary
 * change, a fee run or an admin appointment was pending, and act on it, but
 * could never afterwards see WHO approved WHICH stage or WHEN. The maker-checker
 * record existed and was unreadable, which is most of the way to not having one.
 */
export interface WorkflowDetailDto {
  id: string;
  type: string;
  state: string;
  initiatorId: string;
  initiatorName: string;
  createdAt: Date;
  summary: string | null;
  currentStage: number;
  stageCount: number;
  /** The chain as designed: every stage, in order, decided or not. */
  stages: Array<{
    key: string;
    label: string;
    /** Named when the initiator routed this stage to one person. */
    routedToName: string | null;
    /** Filled once the stage has been decided. */
    decidedBy: WorkflowApprovalDto | null;
  }>;
  trail: WorkflowTrailEntryDto[];
  /** The initiator's files — what the approvers are asked to look at. EMPTY
   *  when `attachmentsRestricted` (the reader may see the request, not its
   *  files). */
  attachments: WorkflowAttachmentDto[];
  /** True when this request has files the reader may NOT open — a sick note on
   *  someone else's leave, read by a reviewer outside its chain. The screen says
   *  so instead of showing an empty list. */
  attachmentsRestricted: boolean;
  /** When this request's files are due for removal (6 years after it was
   *  decided); null while it is undecided. */
  attachmentsRetainUntil: Date | null;
  /** Whether the reader may add or remove files now: the initiator, while the
   *  request is a DRAFT or sent back for revision. Frozen under review, so an
   *  approver approves exactly what they saw. */
  canEditAttachments: boolean;
}

/**
 * One page of the approvals register.
 *
 * The list used to be the 500 most recent requests, unfiltered and unpaged,
 * because the cap's own note says inbox views "only ever surface the most-recent
 * page". True of a queue; wrong here, because this list is ALSO how a school
 * reads its maker-checker record. Measured on 702 requests: the API returned
 * exactly 500, the oldest reachable was three weeks old, and everything before
 * it could not be reached by any means the product offered — the rows existed
 * and nothing could show them. A record that cannot be read is most of the way
 * to not having one.
 */
export interface WorkflowPageDto {
  items: WorkflowInboxItemDto[];
  /** Matching the filter, not the page — so the UI can say how many there are. */
  total: number;
  page: number;
  pageSize: number;
  /**
   * FALSE when `total` is a floor rather than a count.
   *
   * The `mine` queue used to read one capped window of 500 pending requests and
   * report what it found as the total. A school in its fourth year with 666
   * undecided requests was told 500, and the 166 oldest — the people who had
   * waited longest — could not be reached at any page. The queue scans now, so
   * this is true in every ordinary case; it goes false only where a school's
   * undecided pile is larger than any queue can help with, and then it says so
   * instead of rounding down in silence.
   */
  totalIsExact: boolean;
}

/** A senior staff member the initiator can route an approval stage to
 *  (a holder of workflow.review — principal / school_admin / head_teacher /
 *  head_admin / hr_manager). */
export interface WorkflowApproverOptionDto {
  id: string;
  name: string;
  /** Their role names, for display in the picker. */
  roles: string[];
}

// =============================================================================
// Storage used — per school
// =============================================================================

/** One kind of stored file. `unsizedFiles` counts files whose size was never
 *  recorded (older rows, or a feature that does not record one): their bytes
 *  are NOT in `bytes`, and the screen says so rather than reporting zero. */
export interface StorageCategoryDto {
  key: StorageCategoryKey;
  label: string;
  files: number;
  bytes: number;
  unsizedFiles: number;
}

export type StorageCategoryKey =
  | "vault"
  | "admissions"
  | "recordings"
  | "approvals"
  | "discipline"
  | "archives"
  | "materials"
  | "assessments"
  | "tasks"
  | "cvs";

export interface SchoolStorageDto {
  schoolId: string;
  schoolName: string;
  totalBytes: number;
  totalFiles: number;
  unsizedFiles: number;
  categories: StorageCategoryDto[];
  /** Approximate monthly storage cost in USD at S3 Standard list price — an
   *  UPPER bound: documents older than a year sit in Glacier IR at ~a fifth. */
  estimatedMonthlyUsd: number;
}

/** The OPERATOR's view of one school's storage — what the school sees, plus
 *  the figures that make it comparable across the platform. A school's own
 *  report (/billing) stays `SchoolStorageDto`: these are platform judgements. */
export interface OperatorSchoolStorageDto extends SchoolStorageDto {
  /** Pupils on roll (ON_ROLL_STUDENT — the billing seat definition). */
  students: number;
  /** Null when nobody is on roll. */
  bytesPerStudent: number | null;
  /** Times the platform's typical (median) bytes per pupil; null when unknown. */
  timesTypical: number | null;
  /** At least STORAGE_HEAVY_MULTIPLE × typical AND at least STORAGE_HEAVY_MIN_BYTES. */
  heavy: boolean;
  /** Storage cost against the subscription price — ONLY in the same currency. */
  costVsPrice:
    | { comparable: true; currency: "USD"; monthlyPriceUsd: number; share: number }
    | { comparable: false; reason: string };
}

export type StorageSort = "size" | "perStudent";

export interface StorageUsagePageDto {
  /** Schools on this page, in `sort` order. */
  items: OperatorSchoolStorageDto[];
  sort: StorageSort;
  /** Every school with any stored file. */
  total: number;
  page: number;
  pageSize: number;
  /** The whole platform, by category — never narrowed by the page. */
  platform: Omit<SchoolStorageDto, "schoolId" | "schoolName">;
  /** The platform's typical bytes per pupil (median over schools with pupils). */
  typicalBytesPerStudent: number | null;
  /** How many schools are heavy users — over the WHOLE platform, not the page. */
  heavyCount: number;
  /** When these figures were computed. The platform view is ONE aggregate over
   *  every file row, reused for a few minutes (`refreshSeconds`) — say so, so a
   *  file added a minute ago is not taken as missing. */
  computedAt: Date;
  refreshSeconds: number;
}

/** One school's storage on the operator's school page — computed LIVE for the
 *  school (its own rows, index-backed), compared with the platform's cached
 *  typical figure, and with what each retention rule will remove. */
export interface OperatorSchoolStoragePageDto {
  school: OperatorSchoolStorageDto;
  typicalBytesPerStudent: number | null;
  /** When the platform's typical figure was computed (it is cached). */
  typicalComputedAt: Date;
  /** The removal rule for each kind of file, in words — so a large figure can
   *  be read as "will fall away" or "will only grow". */
  retention: Array<{ key: StorageCategoryKey; rule: string }>;
}
