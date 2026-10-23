// =============================================================================
// Approval Workflow Engine — permission constants + the state machine
// =============================================================================
// The engine is a deterministic state machine; every transition is written to an
// immutable WorkflowAuditLog (Postgres). Permissions gate WHO may act; the
// transition map gates WHAT may happen from each state.
// =============================================================================

export const WORKFLOW_PERMISSIONS = {
  /** Initiate a request (leave, purchase order, disciplinary, …) and resubmit it. */
  CREATE: "workflow.create",
  /** View requests (rows narrowed by scope: own, or in-tenant for reviewers). */
  READ: "workflow.read",
  /** Approve / reject / request revision on a pending request (coarse gate; for a
   *  STAGED request the service ALSO enforces the current stage's granular perm). */
  REVIEW: "workflow.review",
  /** Board ultimate veto override on a major (already-approved) workflow. */
  VETO: "workflow.veto",
  /** Stage-1 approver: head of teaching / head of administration. */
  REVIEW_HEAD: "workflow.review.head",
  /** Stage-2 approver: the HR manager. */
  REVIEW_HR: "workflow.review.hr",
  /** Stage-3 (final) approver: the principal. */
  REVIEW_PRINCIPAL: "workflow.review.principal",
  /** Stage 1 of a pupil's departure: raise the exit request. school_admin /
   *  head_teacher — the people who actually handle a child leaving. */
  STUDENT_EXIT_REQUEST: "student.exit.request",
  /** Stage 2, PRINCIPAL ONLY: authorise the exit. Ending a pupil's access and
   *  closing every enrolment is not something one person should be able to do,
   *  and it is not delegable to the tier that raises it. */
  STUDENT_EXIT_APPROVE: "student.exit.approve",
  /** Approve a stale (>7-day) attendance amendment. head_teacher/school_admin/principal. */
  ATTENDANCE_AMEND_REVIEW: "attendance.amend.review",
  /**
   * Approve a STAFF attendance correction older than the window.
   *
   * Held by the SENIOR tier only (principal / school_admin / hr_manager) and NOT
   * by hr_clerk, so a clerk's late correction to somebody's attendance record
   * genuinely reaches a second pair of eyes rather than another clerk's. All
   * three senior roles hold it, so the chain can always be satisfied — a stage
   * with no holder deadlocks an item for ever, which this repo has recorded more
   * than once.
   */
  STAFF_ATTENDANCE_AMEND_REVIEW: "hr.attendance.amend.review",
  /**
   * Approve a change to a school's MONEY CONTROLS — where online fees settle
   * and how large a payment may be before a second signature is needed. The
   * money checker authority itself (`fee.approve`: principal + school_admin,
   * non-elevatable), so the people who countersign payments are the ones who
   * countersign the rules about countersigning.
   */
  MONEY_CONTROL_REVIEW: "fee.approve",
  /**
   * Approve a FEE SCHEDULE before it can generate a single invoice. The money
   * checker authority (`fee.approve`, non-elevatable) — what every family will
   * be billed is a money decision, decided by the people who countersign
   * payments. Reusing it rather than minting a third approval key keeps ONE
   * permission for the review route to admit.
   */
  FEE_SCHEDULE_REVIEW: "fee.approve",
  /**
   * Approve a STANDING DISCOUNT (stage 3) — a sibling, scholarship, staff-child
   * or general discount, or a waiver, that every bill a schedule generates for
   * the pupil will carry. Money given away is a money decision: the same
   * checker authority, the same one permission for the review route to admit.
   */
  STUDENT_DISCOUNT_REVIEW: "fee.approve",
  /**
   * Approve MOVING money already applied to one invoice onto another (stage
   * 5b) — and approve CANCELLING an invoice that holds money, which moves that
   * money into the pupil's credit. Both change what a family is shown to owe
   * without any money arriving: the same checker authority as a payment.
   */
  PAYMENT_REALLOCATION_REVIEW: "fee.approve",
  INVOICE_CANCEL_REVIEW: "fee.approve",
  /**
   * Approve VOIDING a receipt (stage 6b), with or without a replacement. A
   * family's proof of payment stops standing — the same checker authority as
   * the payment it was issued for.
   */
  RECEIPT_VOID_REVIEW: "fee.approve",
  /**
   * Approve a REFUND REQUEST (stage 7a): money going back to a family. The same
   * checker authority as every other money decision.
   */
  REFUND_REQUEST_REVIEW: "fee.approve",
  /**
   * Approve WRITING OFF a reconciliation case (stage 7d): accepting that money
   * the provider and the ledger disagree about will not be recovered or
   * explained. The same checker authority as every other money decision.
   */
  RECON_WRITE_OFF_REVIEW: "fee.approve",
} as const;

export type WorkflowPermission =
  (typeof WORKFLOW_PERMISSIONS)[keyof typeof WORKFLOW_PERMISSIONS];

// ---------------------------------------------------------------------------
// Multi-stage approval chains. A STAGED request carries an ordered list of
// stages; an APPROVE advances `currentStage` (staying PENDING_REVIEW) until the
// LAST stage, which finalizes to APPROVED. Each stage names the granular
// permission its approver must hold; the service ALSO enforces separation of
// duties (the initiator can't review, and a user may act at most once per
// request — so each stage is decided by a different person).
// ---------------------------------------------------------------------------
export interface WorkflowStage {
  /** Stable key for the stage (audited). */
  key: string;
  /** Human label shown in the UI. */
  label: string;
  /** Granular permission the stage's approver must hold. */
  permission: WorkflowPermission;
  /** When set, ONLY this named user may act at this stage (initiator-routed
   *  chains). The permission gate still applies on top. */
  approverId?: string;
  /** Display name of the named approver (denormalised for the UI/audit). */
  approverName?: string;
}

/** Initiator-routed chains: the initiator may pick 2 or 3 named senior staff
 *  (holders of workflow.review) as the approval route. System chains
 *  (GRADE_PUBLISH, FEE_SCHEDULE, …) are FIXED and can never be re-routed. */
export const CUSTOM_CHAIN_MIN_STAGES = 2;
export const CUSTOM_CHAIN_MAX_STAGES = 3;

/** Staff leave / special-request chain: head → HR manager → principal (final). */
export const STAFF_REQUEST_CHAIN: WorkflowStage[] = [
  { key: "HEAD", label: "Head of teaching / administration", permission: WORKFLOW_PERMISSIONS.REVIEW_HEAD },
  { key: "HR", label: "HR manager", permission: WORKFLOW_PERMISSIONS.REVIEW_HR },
  { key: "PRINCIPAL", label: "Principal (final)", permission: WORKFLOW_PERMISSIONS.REVIEW_PRINCIPAL },
];

/**
 * STUDENT EXIT chain: a pupil LEAVES THE SCHOOL.
 *
 * Two stages, and the second is the principal ALONE. Exit is the one action
 * that ends a child's access to the platform and closes their enrolment
 * everywhere at once — it is not a roster edit, and it should not be reachable
 * by one person holding one permission.
 *
 * Stage 1 is whoever handles the leaving in practice (school admin, head
 * teacher): they raise it and confirm records are in order. Stage 2 is the
 * principal, who authorises it. The engine already guarantees the two are
 * DIFFERENT people.
 *
 * Deliberately NOT reusing STAFF_REQUEST_CHAIN: that routes through the HR
 * manager, who has no business in a pupil's departure.
 */
export const STUDENT_EXIT_CHAIN: WorkflowStage[] = [
  { key: "SCHOOL_ADMIN", label: "School admin / head teacher", permission: WORKFLOW_PERMISSIONS.STUDENT_EXIT_REQUEST },
  { key: "PRINCIPAL", label: "Principal (final)", permission: WORKFLOW_PERMISSIONS.STUDENT_EXIT_APPROVE },
];

/** Grade-publish chain: a subject teacher's term grades go live to families only
 *  after the head teacher AND then the principal approve (each a different
 *  person from the initiator — separation of duties, engine-enforced). */
export const GRADE_PUBLISH_CHAIN: WorkflowStage[] = [
  { key: "HEAD", label: "Head teacher", permission: WORKFLOW_PERMISSIONS.REVIEW_HEAD },
  { key: "PRINCIPAL", label: "Principal (final)", permission: WORKFLOW_PERMISSIONS.REVIEW_PRINCIPAL },
];

/**
 * Lesson-note / content publish: head teacher, then principal.
 *
 * This type already went through the engine but with NO chain, which made it
 * legacy single-stage — any one `workflow.review` holder could put a lesson in
 * front of a class. Content a child reads deserves the same two pairs of eyes as
 * the grades they are given for it, so it now mirrors GRADE_PUBLISH exactly.
 * Each stage must be a DIFFERENT person from the author and from each other —
 * separation of duties, engine-enforced.
 */
export const LMS_CONTENT_PUBLISH_CHAIN: WorkflowStage[] = [
  { key: "HEAD", label: "Head teacher", permission: WORKFLOW_PERMISSIONS.REVIEW_HEAD },
  { key: "PRINCIPAL", label: "Principal (final)", permission: WORKFLOW_PERMISSIONS.REVIEW_PRINCIPAL },
];

/** Exam-schedule approval: the whole term's exam schedule goes live only after
 *  the head teacher AND then the principal approve (each a different person from
 *  the submitter — separation of duties, engine-enforced). Mirrors GRADE_PUBLISH. */
export const EXAM_SCHEDULE_CHAIN: WorkflowStage[] = [
  { key: "HEAD", label: "Head teacher", permission: WORKFLOW_PERMISSIONS.REVIEW_HEAD },
  { key: "PRINCIPAL", label: "Principal (final)", permission: WORKFLOW_PERMISSIONS.REVIEW_PRINCIPAL },
];

/** CBT answer-key release: the principal alone signs off before students may
 *  see a closed exam's correct answers (the requesting teacher can never be the
 *  approver — separation of duties, engine-enforced). */
export const CBT_ANSWER_RELEASE_CHAIN: WorkflowStage[] = [
  { key: "PRINCIPAL", label: "Principal (final)", permission: WORKFLOW_PERMISSIONS.REVIEW_PRINCIPAL },
];

/**
 * Money-control change (security findings F9 and F21): moving the school's fee
 * SETTLEMENT bank account, or RAISING the payment-approval threshold. Either,
 * done by one person, takes the school's money or switches off its two-person
 * rule — so a DIFFERENT fee approver must agree (engine-enforced
 * requester ≠ approver). Lowering the threshold tightens the control and is
 * applied at once.
 */
export const MONEY_CONTROL_CHAIN: WorkflowStage[] = [
  { key: "FINANCE_SENIOR", label: "Principal / school admin (fee approver)", permission: WORKFLOW_PERMISSIONS.MONEY_CONTROL_REVIEW },
];

/** Fee schedule approval: ONE fee approver who is not the person who submitted
 *  it (engine-enforced). Bursar, principal and school_admin all hold
 *  `fee.approve`, so the stage can be satisfied in a school with any one of
 *  them plus whoever wrote the schedule. */
export const FEE_SCHEDULE_APPROVAL_CHAIN: WorkflowStage[] = [
  { key: "FEE_APPROVER", label: "Fee approver (bursar / principal / school admin)", permission: WORKFLOW_PERMISSIONS.FEE_SCHEDULE_REVIEW },
];

/** Standing discount approval: ONE fee approver who is not the requester
 *  (engine-enforced) — the same shape as a fee schedule's. */
export const STUDENT_DISCOUNT_APPROVAL_CHAIN: WorkflowStage[] = [
  { key: "FEE_APPROVER", label: "Fee approver (bursar / principal / school admin)", permission: WORKFLOW_PERMISSIONS.STUDENT_DISCOUNT_REVIEW },
];

/** Reallocation (stage 5b): ONE fee approver who is not the requester. */
export const PAYMENT_REALLOCATION_CHAIN: WorkflowStage[] = [
  { key: "FEE_APPROVER", label: "Fee approver (bursar / principal / school admin)", permission: WORKFLOW_PERMISSIONS.PAYMENT_REALLOCATION_REVIEW },
];

/** Cancelling an invoice that holds money (stage 5b): ONE fee approver who is
 *  not the requester. An invoice holding nothing is cancelled at once. */
export const INVOICE_CANCEL_TO_CREDIT_CHAIN: WorkflowStage[] = [
  { key: "FEE_APPROVER", label: "Fee approver (bursar / principal / school admin)", permission: WORKFLOW_PERMISSIONS.INVOICE_CANCEL_REVIEW },
];

/** Voiding a receipt (stage 6b): ONE fee approver who is not the requester. */
export const RECEIPT_VOID_CHAIN: WorkflowStage[] = [
  { key: "FEE_APPROVER", label: "Fee approver (bursar / principal / school admin)", permission: WORKFLOW_PERMISSIONS.RECEIPT_VOID_REVIEW },
];

/** A refund request (stage 7a): ONE fee approver who is not the requester. */
export const REFUND_REQUEST_CHAIN: WorkflowStage[] = [
  { key: "FEE_APPROVER", label: "Fee approver (bursar / principal / school admin)", permission: WORKFLOW_PERMISSIONS.REFUND_REQUEST_REVIEW },
];

/** Writing off a reconciliation case (stage 7d): ONE fee approver who is not the requester. */
export const RECON_WRITE_OFF_CHAIN: WorkflowStage[] = [
  { key: "FEE_APPROVER", label: "Fee approver (bursar / principal / school admin)", permission: WORKFLOW_PERMISSIONS.RECON_WRITE_OFF_REVIEW },
];

/** Attendance amendment: a teacher's edit to a register older than 7 days needs
 *  ONE senior approver — a head teacher, school admin or principal (a DIFFERENT
 *  person from the teacher, engine-enforced). Leadership edits such registers
 *  directly and never raise this. */
export const ATTENDANCE_AMENDMENT_CHAIN: WorkflowStage[] = [
  { key: "SENIOR", label: "Head teacher / school admin", permission: WORKFLOW_PERMISSIONS.ATTENDANCE_AMEND_REVIEW },
];

/**
 * STAFF attendance amendment: a correction to a staff register older than
 * `STAFF_ATTENDANCE_AMEND_WINDOW_DAYS` needs a SECOND holder of
 * `hr.attendance.amend` — a different person from whoever raised it, which the
 * engine enforces via `mustNotBeInitiator`.
 *
 * The reviewer permission is the SENIOR tier's, not the same `hr.attendance.amend`
 * that raised it: an hr_clerk's late correction should reach a manager, not
 * another clerk. Three roles hold it, so the chain always has a holder.
 */
export const STAFF_ATTENDANCE_AMENDMENT_CHAIN: WorkflowStage[] = [
  { key: "HR_SECOND", label: "Principal / school admin / HR manager", permission: WORKFLOW_PERMISSIONS.STAFF_ATTENDANCE_AMEND_REVIEW },
];

/**
 * How long a staff attendance record stays directly correctable.
 *
 * Same seven days as the pupil register, and for the same reason: a correction
 * made while the week is still live is ordinary administration, and one made
 * long afterwards is a claim about the past that somebody should countersign.
 */
export const STAFF_ATTENDANCE_AMEND_WINDOW_DAYS = 7;

export const WORKFLOW_STATES = [
  "DRAFT",
  "PENDING_REVIEW",
  "REVISION_REQUESTED",
  "APPROVED",
  "REJECTED",
] as const;
export type WorkflowState = (typeof WORKFLOW_STATES)[number];

export const WORKFLOW_ACTIONS = [
  "SUBMIT",
  "APPROVE",
  "REJECT",
  "REQUEST_REVISION",
  "VETO",
] as const;
export type WorkflowAction = (typeof WORKFLOW_ACTIONS)[number];

/**
 * The deterministic transition table. `TRANSITIONS[state][action]` is the next
 * state, or undefined if that action is illegal from that state.
 *   DRAFT/REVISION_REQUESTED --SUBMIT--> PENDING_REVIEW
 *   PENDING_REVIEW --APPROVE--> APPROVED | --REJECT--> REJECTED
 *                  --REQUEST_REVISION--> REVISION_REQUESTED
 *   PENDING_REVIEW --VETO--> REJECTED   (board stops it before it takes effect)
 *   APPROVED       --VETO--> REJECTED   (board records disapproval; does NOT undo)
 */
export const WORKFLOW_TRANSITIONS: Record<
  WorkflowState,
  Partial<Record<WorkflowAction, WorkflowState>>
> = {
  DRAFT: { SUBMIT: "PENDING_REVIEW" },
  REVISION_REQUESTED: { SUBMIT: "PENDING_REVIEW" },
  PENDING_REVIEW: {
    APPROVE: "APPROVED",
    REJECT: "REJECTED",
    REQUEST_REVISION: "REVISION_REQUESTED",
    // THE BOARD CAN STOP IT BEFORE IT HAPPENS.
    //
    // VETO used to be reachable ONLY from APPROVED, which is the one moment it
    // cannot work: a veto is only reachable after the approval's reactor has
    // already run in-tx — the role granted, the charges on families' invoices,
    // the register amended, the marks published — and every reactor opens
    // `if (state !== "APPROVED") return`, so the REJECTED fan-out a veto
    // produces is a no-op by construction in every module. The board's only
    // veto was a post-hoc one that changed nothing.
    //
    // From PENDING_REVIEW it is a real control: the request never reaches
    // APPROVED, no reactor runs, and there is nothing to unwind. That is what a
    // board veto is in governance — blocking a decision, not undoing one.
    VETO: "REJECTED",
  },
  // Kept, because a board must still be able to RECORD disapproval of something
  // already done. It does not reverse it, and the notice says so.
  APPROVED: { VETO: "REJECTED" },
  REJECTED: {},
};

/** Which permission an action requires. */
export const WORKFLOW_ACTION_PERMISSION: Record<WorkflowAction, WorkflowPermission> = {
  SUBMIT: WORKFLOW_PERMISSIONS.CREATE, // initiator resubmits
  APPROVE: WORKFLOW_PERMISSIONS.REVIEW,
  REJECT: WORKFLOW_PERMISSIONS.REVIEW,
  REQUEST_REVISION: WORKFLOW_PERMISSIONS.REVIEW,
  VETO: WORKFLOW_PERMISSIONS.VETO,
};

export const WORKFLOW_TYPES = [
  "LEAVE",
  "STAFF_REQUEST",
  "PURCHASE_ORDER",
  "DISCIPLINARY",
  "LMS_CONTENT_PUBLISH",
  "FEE_SCHEDULE",
  "GRADE_PUBLISH",
  "CBT_EXAM_PUBLISH",
  "CBT_ANSWER_RELEASE",
  "EXAM_SCHEDULE_APPROVAL",
  "ADMIN_APPOINTMENT",
  "ATTENDANCE_AMENDMENT",
  "STAFF_ATTENDANCE_AMENDMENT",
  "STUDENT_EXIT",
  "MONEY_CONTROL_CHANGE",
  "FEE_SCHEDULE_APPROVAL",
  "STUDENT_DISCOUNT_APPROVAL",
  "PAYMENT_REALLOCATION",
  "INVOICE_CANCEL_TO_CREDIT",
  // Stage 6b. Voiding a receipt (POST /receipts/:id/void), with or without a
  // replacement. Raised by ReceiptService only, finalised by its hook.
  "RECEIPT_VOID",
  // Stage 7a. Refunding a payment (POST /payments/:id/refunds). Raised by
  // RefundService only, finalised by its hook.
  "REFUND_REQUEST",
  // Stage 7d. Writing off a reconciliation case (POST
  // /fees/reconciliation/cases/:id/write-off). Raised by ReconciliationCaseService
  // only, finalised by its hook.
  "RECON_WRITE_OFF",
  // A SETTLEMENT FILE someone imported says card payments the provider had not
  // been seen to settle were settled. One person's file must not close those
  // "not yet settled" cases on its own word — a forged line would hide money
  // that never arrived — so the cases it covers wait here for a DIFFERENT fee
  // approver. A settlement the PROVIDER reports (the daily pull) still closes
  // them by itself. Raised by ReconciliationCaseService only.
  "RECON_SETTLEMENT_CONFIRM",
] as const;
export type WorkflowType = (typeof WORKFLOW_TYPES)[number];

/** Types that route through the multi-stage STAFF_REQUEST_CHAIN. */
export const STAGED_WORKFLOW_TYPES: ReadonlySet<WorkflowType> = new Set<WorkflowType>([
  "LEAVE",
  "STAFF_REQUEST",
]);

// ---------------------------------------------------------------------------
// Special-request categories + per-type initiation rules. A STAFF_REQUEST
// carries a structured payload { category, details, neededBy? }. Each workflow
// TYPE declares who may initiate it from the API: self-service (any staff with
// workflow.create), gated by an extra permission, or system-only (created by a
// service, never the public create endpoint).
// ---------------------------------------------------------------------------
/** At most this many files on one approval request. A request is a decision,
 *  not a filing cabinet: past a handful an approver stops reading them. */
export const MAX_WORKFLOW_ATTACHMENTS = 5;

/**
 * How long an approval request's files are kept after the request is DECIDED
 * (approved or rejected): six years, then the retention sweep removes the
 * bytes. The attachment row and its SHA-256 stay, so the decision record still
 * names the document it was made on. Six years covers the common statutory
 * window for employment and financial records; drafts and requests still under
 * review are never touched.
 */
export const WORKFLOW_ATTACHMENT_RETENTION_YEARS = 6;

/** The date a decided request's files are due for removal — ONE definition,
 *  shared by the sweep and every screen that states it. Null while undecided. */
export function attachmentRetainUntil(state: string, decidedAt: Date): Date | null {
  if (state !== "APPROVED" && state !== "REJECTED") return null;
  const d = new Date(decidedAt);
  d.setUTCFullYear(d.getUTCFullYear() + WORKFLOW_ATTACHMENT_RETENTION_YEARS);
  return d;
}

/**
 * Request types whose files are personal data of a special kind — a LEAVE
 * request's attachment is a sick note, i.e. health data. Their files are
 * readable only by the applicant, whoever is deciding the CURRENT stage, anyone
 * who already decided a stage of THAT request, and HR (`hr.leave.manage`) — not
 * by every school-wide reviewer, and not by the board's oversight veto. Those
 * readers still see that a file EXISTS (a count), never its name or contents:
 * a file name can disclose a diagnosis.
 */
export const RESTRICTED_ATTACHMENT_TYPES: readonly string[] = ["LEAVE"];

/** States in which the INITIATOR may still add or remove files. Once a request
 *  is under review its attachments are frozen, so every approver approves the
 *  same documents; a revision request reopens them. */
export const WORKFLOW_ATTACHMENT_EDITABLE_STATES = ["DRAFT", "REVISION_REQUESTED"] as const;

export const SPECIAL_REQUEST_CATEGORIES = [
  "EQUIPMENT",
  "TRAVEL",
  "TRAINING",
  "ALLOWANCE",
  "DOCUMENT_LETTER",
  "TRANSFER",
  "OTHER",
] as const;
export type SpecialRequestCategory = (typeof SPECIAL_REQUEST_CATEGORIES)[number];

export interface WorkflowTypeMeta {
  label: string;
  /** Any staff member (workflow.create) may initiate it. */
  selfService: boolean;
  /** Extra permission required to initiate when not self-service. */
  initiatePermission?: string;
  /** Created only by a service (never via the public create endpoint). */
  systemOnly?: boolean;
}

export const WORKFLOW_TYPE_META: Record<WorkflowType, WorkflowTypeMeta> = {
  LEAVE: { label: "Leave", selfService: true },
  // A pupil leaving. systemOnly: it is raised by the student-exit endpoint,
  // never typed into the generic "new request" form, so the payload always
  // carries the studentId the reactor needs.
  STUDENT_EXIT: { label: "Student exit", selfService: false, systemOnly: true },
  STAFF_REQUEST: { label: "Special request", selfService: true },
  // A change to where fees settle or to the payment-approval threshold. Raised
  // by the fees endpoints only (systemOnly), approved by a different fee
  // approver, applied by the finalized hook in FeesModule.
  MONEY_CONTROL_CHANGE: { label: "Money control change", selfService: false, systemOnly: true },
  // A FEE SCHEDULE (stage 2) — what a term costs and who pays which part.
  // Raised by POST /fees/schedules/:id/submit (systemOnly), approved by a
  // different fee approver, finalised by FeeScheduleService's hook. NOT the
  // older FEE_SCHEDULE type, which is the hostel/transport fee RUN.
  FEE_SCHEDULE_APPROVAL: { label: "Fee schedule approval", selfService: false, systemOnly: true },
  // A STANDING DISCOUNT (stage 3) on one pupil, applied to every bill a fee
  // schedule generates for them in its period. Raised by POST /fees/discounts
  // (systemOnly), approved by a different fee approver, finalised by
  // FeeDiscountService's hook.
  STUDENT_DISCOUNT_APPROVAL: { label: "Standing discount", selfService: false, systemOnly: true },
  // Stage 5b. Moving money applied to one invoice onto another of the same
  // pupil (POST /payments/:id/reallocate), and cancelling an invoice that holds
  // money into the pupil's credit (POST /invoices/:id/cancel). Raised by
  // AllocationService only, finalised by its hooks in the approval's own tx.
  PAYMENT_REALLOCATION: { label: "Move a payment", selfService: false, systemOnly: true },
  INVOICE_CANCEL_TO_CREDIT: { label: "Cancel invoice into credit", selfService: false, systemOnly: true },
  RECEIPT_VOID: { label: "Void a receipt", selfService: false, systemOnly: true },
  REFUND_REQUEST: { label: "Refund a payment", selfService: false, systemOnly: true },
  RECON_WRITE_OFF: { label: "Close or write off a reconciliation case", selfService: false, systemOnly: true },
  RECON_SETTLEMENT_CONFIRM: { label: "Confirm a settlement file's not-yet-settled payments", selfService: false, systemOnly: true },
  PURCHASE_ORDER: { label: "Purchase order", selfService: false, initiatePermission: "fee.manage" },
  DISCIPLINARY: { label: "Disciplinary", selfService: false, initiatePermission: "rbac.manage" },
  LMS_CONTENT_PUBLISH: { label: "Content publish", selfService: false, systemOnly: true },
  // Maker-checker on facilities MONEY: hostel/transport fee runs initiated by a
  // (head-)warden or head driver are created by the fee endpoints as a request
  // and post ONLY after a workflow.review holder (school_admin/principal — a
  // different person, engine-enforced) approves. Admins still post directly.
  FEE_SCHEDULE: { label: "Fee schedule", selfService: false, systemOnly: true },
  // Maker-checker on report-card grades: a teacher's "publish" raises this
  // request (created by TermResultService, never the public endpoint) and the
  // grades reach families ONLY after head teacher + principal approve.
  GRADE_PUBLISH: { label: "Grade publish", selfService: false, systemOnly: true },
  // Maker-checker on CBT exams: publishing an exam to students is requested by
  // its author (CbtService, never the public endpoint) and goes live ONLY after
  // a DIFFERENT workflow.review holder (school_admin/principal) approves.
  CBT_EXAM_PUBLISH: { label: "CBT exam publish", selfService: false, systemOnly: true },
  // Releasing a closed CBT exam's answer key to students: the subject teacher
  // requests it; the key reaches students ONLY after the principal approves.
  CBT_ANSWER_RELEASE: { label: "CBT answer release", selfService: false, systemOnly: true },
  // Maker-checker on the whole EXAM SCHEDULE: a school admin/principal submits the
  // term's schedule (all subject sittings at once) via ExamService; it is approved
  // head teacher → principal, and on approval every linked CBT exam is published
  // (still not OPEN — a per-exam day-of release opens it).
  EXAM_SCHEDULE_APPROVAL: { label: "Exam schedule approval", selfService: false, systemOnly: true },
  // Maker-checker on the ADMIN TIER: appointing a junior_admin — or stacking
  // further roles onto one — is requested by a senior (school_admin/principal
  // via /admin/roles; AdminService raises it, never the public endpoint) and
  // lands ONLY after a DIFFERENT workflow.review holder approves.
  ADMIN_APPOINTMENT: { label: "Admin role assignment", selfService: false, systemOnly: true },
  // Maker-checker on a STALE attendance register: a teacher editing a register
  // older than 7 days raises this (AttendanceService, never the public endpoint);
  // the change applies ONLY after a head teacher / school admin / principal
  // (a different person) approves. Leadership edits such registers directly.
  ATTENDANCE_AMENDMENT: { label: "Attendance amendment", selfService: false, systemOnly: true },
  STAFF_ATTENDANCE_AMENDMENT: { label: "Staff attendance amendment", selfService: false, systemOnly: true },
};

/** Pure: may a user with these permissions initiate this type via the API? */
export function canInitiateWorkflowType(type: WorkflowType, permissions: string[]): boolean {
  const meta = WORKFLOW_TYPE_META[type];
  if (!meta || meta.systemOnly) return false;
  if (!permissions.includes(WORKFLOW_PERMISSIONS.CREATE)) return false;
  if (meta.selfService) return true;
  return meta.initiatePermission ? permissions.includes(meta.initiatePermission) : false;
}

/** Role -> workflow permissions (section 2 matrix). */
export const WORKFLOW_ROLE_PERMISSIONS = {
  board: [WORKFLOW_PERMISSIONS.READ, WORKFLOW_PERMISSIONS.VETO],
  principal: [
    WORKFLOW_PERMISSIONS.CREATE,
    WORKFLOW_PERMISSIONS.READ,
    WORKFLOW_PERMISSIONS.REVIEW,
  ],
  school_admin: [
    WORKFLOW_PERMISSIONS.CREATE,
    WORKFLOW_PERMISSIONS.READ,
    WORKFLOW_PERMISSIONS.REVIEW,
  ],
  teacher: [WORKFLOW_PERMISSIONS.CREATE, WORKFLOW_PERMISSIONS.READ],
  accountant: [WORKFLOW_PERMISSIONS.CREATE, WORKFLOW_PERMISSIONS.READ],
  hr_clerk: [WORKFLOW_PERMISSIONS.CREATE, WORKFLOW_PERMISSIONS.READ],
} as const;

/** One decision already recorded on a request. Mirrors the engine's StageApproval. */
export interface RecordedApproval {
  stageKey: string;
  approverId: string;
  at: string;
  viaElevation?: boolean;
}

/**
 * Can THIS person decide THIS request right now?
 *
 * The approvals page lists the whole tenant's register — leadership should see
 * what is in flight — but it offered Approve / Reject / Request revision on
 * every pending row to anyone holding the GENERIC `workflow.review`. The engine
 * decides by four narrower rules, so those buttons were an invitation to a 403:
 * a school_admin met "You are not the Principal (final) approver" on a row the
 * page had just invited them to approve.
 *
 * The rules, in the engine's own order:
 *   - the request is PENDING_REVIEW;
 *   - you are not its initiator (separation of duties);
 *   - a ROUTED stage names one person and only they may act — unless they have
 *     LEFT the school, which is what `namedApproverActive: false` means and is
 *     the engine's self-healing fallback;
 *   - you hold the CURRENT stage's granular permission (an elevation grant
 *     counts: the guard merges it into `permissions` before anything reads it);
 *   - you have not already acted on this request, at any stage.
 *
 * Legacy single-stage requests carry no chain, so the generic `workflow.review`
 * is the whole gate — matching the engine, which skips every staged rule when
 * `stages` is empty.
 *
 * Pure and shared so the page and the engine cannot drift into disagreeing
 * about who may act, which is the failure this whole field exists to prevent.
 */
/**
 * The page on which an approver can SEE what a request is about. One mapping,
 * so the inbox and anything else that links to a request agree. Ids come from
 * the request's own payload, written by the service that raised it; anything
 * that is not a plain id is ignored rather than put into a URL.
 */
export function workflowSubjectHref(type: string, payload: unknown): string | null {
  const pl = (payload ?? {}) as Record<string, unknown>;
  const id = (v: unknown) => (typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v) ? v : null);
  switch (type) {
    case "LMS_CONTENT_PUBLISH": {
      const contentId = id(pl.contentId);
      return contentId ? `/content/${contentId}` : null;
    }
    case "GRADE_PUBLISH":
      // The class broadsheet on the gradebook shows every mark in the batch.
      return "/gradebook";
    case "CBT_EXAM_PUBLISH":
    case "CBT_ANSWER_RELEASE":
      return "/cbt";
    case "FEE_SCHEDULE_APPROVAL": {
      // Every item, rule and the live preview — what the approver is signing.
      const scheduleId = id(pl.scheduleId);
      return scheduleId ? `/fees/schedules/${scheduleId}` : null;
    }
    case "STUDENT_DISCOUNT_APPROVAL":
      // The pupil's discounts, with this one and what it rests on.
      return "/fees/discounts";
    case "MONEY_CONTROL_CHANGE":
      // The settlement account and the money-policy card the change would alter.
      return "/fees/reports";
    case "PAYMENT_REALLOCATION": {
      // The payment, every invoice its money is on, and the move proposed.
      const paymentId = id(pl.paymentId);
      return paymentId ? `/fees/payments/${paymentId}` : null;
    }
    case "INVOICE_CANCEL_TO_CREDIT": {
      // The invoice: its lines, what it has been paid and by which payments.
      const invoiceId = id(pl.invoiceId);
      return invoiceId ? `/fees/${invoiceId}` : null;
    }
    case "RECEIPT_VOID": {
      // The payment: the receipt, its code, and everything the money did.
      const paymentId = id(pl.paymentId);
      return paymentId ? `/fees/payments/${paymentId}` : null;
    }
    case "REFUND_REQUEST": {
      // The payment: what it paid, what is still refundable, and every other
      // refund of it — open or done.
      const paymentId = id(pl.paymentId);
      return paymentId ? `/fees/payments/${paymentId}` : null;
    }
    case "RECON_WRITE_OFF": {
      // The case: what the provider paid, what we expected, and who has looked.
      const caseId = id(pl.caseId);
      return caseId ? `/fees/reconciliation/cases/${caseId}` : null;
    }
    case "RECON_SETTLEMENT_CONFIRM": {
      // The settlement as imported: every line, and which payment each matched.
      const settlementId = id(pl.settlementId);
      return settlementId ? `/fees/settlements/${settlementId}` : "/fees/reconciliation";
    }
    default:
      return null;
  }
}

export function canDecideWorkflowNow(
  request: {
    state: string;
    initiatorId: string;
    currentStage: number;
    stages: WorkflowStage[] | null;
    approvals: RecordedApproval[] | null;
  },
  actor: { userId: string; permissions: string[] },
  /** False ONLY when the stage is routed to somebody who is no longer ACTIVE. */
  namedApproverActive = true,
): boolean {
  if (request.state !== "PENDING_REVIEW") return false;
  if (request.initiatorId === actor.userId) return false;
  const stages = request.stages ?? [];
  if (stages.length === 0) return actor.permissions.includes(WORKFLOW_PERMISSIONS.REVIEW);
  const stage = stages[request.currentStage];
  if (!stage) return false;
  if (stage.approverId && stage.approverId !== actor.userId && namedApproverActive) return false;
  if (!actor.permissions.includes(stage.permission)) return false;
  return !(request.approvals ?? []).some((a) => a.approverId === actor.userId);
}
