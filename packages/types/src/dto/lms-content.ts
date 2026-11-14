// =============================================================================
// LMS learning content DTOs — materials / lessons / quizzes / forum threads
// =============================================================================
// Approval-gated: content authored by a teacher (own class) or school_admin goes
// DRAFT -> PENDING_APPROVAL -> (principal review) -> PUBLISHED | REJECTED |
// REVISION_REQUESTED. Only PUBLISHED content is visible to enrolled students.
// Quiz definitions + auto-grading and forum posts live here. Server-form (Date
// fields are Date); the web consumes Serialized<…>.
// =============================================================================

import type { LatePenaltyRule } from "../lms-rules";

export type LmsContentType = "MATERIAL" | "LESSON" | "QUIZ" | "FORUM_THREAD" | "VIDEO" | "ASSIGNMENT";

/** Where a VIDEO comes from. Embed providers are canonicalised + host-allowlisted
 *  server-side (only youtube/vimeo) so no arbitrary iframe src ever reaches a
 *  student. FILE is a video uploaded to the tenant's object storage. */
export type VideoProvider = "YOUTUBE" | "VIMEO";
export type LmsContentStatus =
  | "DRAFT"
  | "PENDING_APPROVAL"
  | "PUBLISHED"
  | "REJECTED"
  | "REVISION_REQUESTED";

export type QuizQuestionType = "MCQ" | "TF" | "SHORT" | "ESSAY";

/** One quiz question. `answer` is the SERVER-ONLY answer key (never sent to a
 *  student until they've attempted — see LmsContentDto.body redaction). */
export interface QuizQuestionDto {
  id: string;
  type: QuizQuestionType;
  prompt: string;
  /** MCQ options (ignored for TF/SHORT). */
  options?: string[];
  /** Answer key: MCQ = option index as string; TF = "true"/"false"; SHORT = text. */
  answer: string;
  /** Optional marks for this question (default 1). */
  points?: number;
  /** The syllabus topic this question tests (a `subject_syllabus_item` id) —
   *  what topic mastery is counted by. Falls back to the quiz's own topic. */
  topicId?: string | null;
  /** SERVER-COMPUTED, for a taker only, never stored: the order to SHOW the MCQ
   *  options in, as ORIGINAL indices. The pupil still answers with the original
   *  index, so shuffling the display can never change a mark. */
  optionOrder?: number[];
}

export type QuizScoring = "BEST" | "LATEST";

export interface QuizDefDto {
  questions: QuizQuestionDto[];
  /** Availability window (ISO). Attempts before opensAt / after closesAt are rejected. */
  opensAt?: string;
  closesAt?: string;
  /** Max attempts per student (default 1). */
  maxAttempts?: number;
  /** Question bank: draw this many random questions per student (default = all).
   *  The subset is deterministic per student, so it's stable across reloads. */
  drawCount?: number;
  /** Time limit in minutes (advisory/displayed; a soft limit). */
  timeLimitMinutes?: number;
  /** Which attempt counts toward the result (default BEST). */
  scoring?: QuizScoring;
  /** Show each pupil the MCQ options in their own order. */
  shuffleOptions?: boolean;
  /** Show each pupil the questions in their own order. */
  shuffleQuestions?: boolean;
}

/** A lesson is a list of typed, PLAIN-TEXT blocks — never raw HTML. Rendering
 *  the text through auto-escaping React components removes the stored-XSS vector
 *  a free-form HTML body carried (defense in depth: not just the approval gate).
 *  Legacy `{html}` lessons are converted to `paragraph` blocks on read. */
export type LessonBlockType =
  | "heading"
  | "paragraph"
  | "bullets"
  | "numbered"
  | "code"
  | "math"
  | "callout"
  | "quote";
export type LessonBlock =
  | { type: "heading"; text: string; level: 2 | 3 }
  | { type: "paragraph"; text: string }
  | { type: "bullets"; items: string[] }
  | { type: "numbered"; items: string[] }
  | { type: "code"; code: string; lang?: string }
  /** TeX source, rendered in a styled math block (KaTeX visual pass is future). */
  | { type: "math"; tex: string }
  | { type: "callout"; text: string; tone: "info" | "warn" | "tip" }
  | { type: "quote"; text: string };

/** The polymorphic content body (shape depends on `type`). */
export type LmsContentBody =
  | { kind: "MATERIAL"; description?: string }
  | { kind: "LESSON"; blocks: LessonBlock[] }
  | { kind: "QUIZ"; quiz: QuizDefDto }
  | { kind: "FORUM_THREAD"; intro: string }
  /** `url` is the CANONICAL, host-allowlisted embed URL (server-normalised). */
  | { kind: "VIDEO"; provider: VideoProvider; url: string; description?: string }
  /** A video the teacher UPLOADED (MP4). No URL is stored: the file rides the
   *  item's `fileKey`, goes through the same head teacher → principal approval,
   *  and plays through a short-lived signed link (the recordings CDN when
   *  configured). */
  | { kind: "VIDEO"; provider: "UPLOAD"; description?: string }
  /** An assignment brief. `dueAt` is an ISO string; `points` is the max mark. */
  | {
      kind: "ASSIGNMENT";
      instructions: string;
      dueAt?: string;
      allowLate?: boolean;
      points?: number;
      /** This assignment's own late rule; absent = the school's rule (if any). */
      latePenalty?: LatePenaltyRule;
      /** Whether a pupil may answer with a FILE (photo / PDF) as well as text. */
      allowFile?: boolean;
    };

export type LmsSubmissionStatus = "SUBMITTED" | "GRADED";

/** One student's submission to an ASSIGNMENT (text; file attachment is a follow-up). */
export interface LmsSubmissionDto {
  id: string;
  contentId: string;
  studentId: string;
  studentName: string;
  text: string;
  status: LmsSubmissionStatus;
  /** Mark out of the assignment's `points` (null until graded). */
  grade: number | null;
  feedback: string | null;
  /** True if submitted after the assignment's dueAt. */
  late: boolean;
  submittedAt: Date;
  gradedAt: Date | null;
  /** The attached file, once its bytes have been checked; null if none. */
  file: { name: string; type: string | null; sizeBytes: number | null } | null;
  /** Percent off for lateness, fixed when submitted. */
  penaltyPercent: number;
  penaltyWaived: boolean;
  /** The mark that counts (grade less any unwaived penalty). */
  effectiveGrade: number | null;
}

/**
 * One item in a student's cross-class learning list.
 *
 * Deliberately lighter than LmsContentDto: this view is a to-do list, so it carries
 * what you need to decide what to open next and nothing more. Notably it omits
 * `body` — a quiz body per item, across every class, would be a large payload for a
 * page nobody reads the content ON.
 */
export interface MyLearningItemDto {
  id: string;
  classId: string;
  className: string;
  type: LmsContentType;
  title: string;
  completed: boolean;
  createdAt: string;
  /** When it is due (an assignment's deadline, a quiz's closing time). */
  dueAt: string | null;
  /** Why the pupil cannot open it yet (unlock-in-order), or null. */
  locked: string | null;
}

/** A student's learning across every class they are enrolled in. */
export interface MyLearningDto {
  /** Unfinished items across ALL the pupil's published content — counted in
   *  SQL, not off `items`, which is capped. */
  outstanding: number;
  /** Every published item the pupil can see; `items` is the newest of them. */
  total: number;
  items: MyLearningItemDto[];
  /** The subject rule (see `narrowToOfferedSubjects`): true = narrowed to the
   *  pupil's approved subjects, false = it applies but failed OPEN (no current
   *  term or no approved selection, so every subject is shown), null = n/a. */
  narrowed: boolean | null;
}

export interface LmsContentDto {
  id: string;
  classId: string;
  type: LmsContentType;
  title: string;
  status: LmsContentStatus;
  authorName: string;
  /** The content body. For a QUIZ shown to a STUDENT, the per-question `answer`
   *  keys are stripped server-side (only the author/staff see the key). */
  body: LmsContentBody;
  /** MATERIAL / uploaded VIDEO: original filename of the uploaded file (if any). */
  fileName: string | null;
  /** True once the uploaded file has ARRIVED and been checked — a name alone
   *  only means an upload was started. */
  fileReady: boolean;
  /** The linked approval workflow request id, once submitted. */
  approvalRequestId: string | null;
  /** The module/unit this item belongs to, or null (ungrouped / "General"). */
  moduleId: string | null;
  /** Gradebook tag: the subject this QUIZ/ASSIGNMENT counts toward, or null.
   *  A tagged item can be pulled into the term report card's CA component. */
  subjectId: string | null;
  /** Gradebook tag: the term this QUIZ/ASSIGNMENT counts toward, or null. */
  termId: string | null;
  /** For a STUDENT viewer: whether they have marked this item complete. Always
   *  false for staff/parents (not applicable). */
  completed: boolean;
  /** Release time; a future one = scheduled (staff see it, pupils do not). */
  publishAt: Date | null;
  /** The due instant derived from the body, or null. */
  dueAt: Date | null;
  /** Pupils this is set for; EMPTY = the whole class. Staff only — a pupil is
   *  never shown who else was or was not given a piece of work. */
  audienceStudentIds: string[];
  moduleOrder: number;
  /** Why this pupil cannot open it yet (unlock-in-order), or null. */
  locked: string | null;
  /**
   * ON THE APPROVAL QUEUE ONLY: where the item sits in its two-person chain.
   * `stage` is the label of the stage it waits at ("Head teacher", "Principal
   * (final)"); `awaitingMe` is the engine's own rule (`canDecideWorkflowNow`)
   * applied to the reader, so the queue offers Approve only where it would
   * succeed. `final` says whether an approval here PUBLISHES or passes it on.
   * Absent everywhere else.
   */
  approval?: { stage: string | null; awaitingMe: boolean; final: boolean };
  /** ON THE ITEM PAGE ONLY: where this sits — the class, and the subject it is
   *  tagged to (null = the whole class). The page showed a title and an author
   *  and nothing saying which class or subject a pupil was looking at. */
  context?: { className: string; subjectName: string | null };
  createdAt: Date;
  updatedAt: Date;
}

/** One student's aggregated LMS score for a (class, subject, term), ready to be
 *  pulled into the report card's "assignment" CA component. Signals for the
 *  teacher — nothing is written to the report card until they apply + publish. */
export interface LmsGradeRowDto {
  studentId: string;
  studentName: string;
  /** Points earned / possible across tagged, PUBLISHED quizzes (best/latest per
   *  quiz per the quiz's own scoring rule) and graded assignments. */
  quizEarned: number;
  quizPossible: number;
  assignmentEarned: number;
  assignmentPossible: number;
  earned: number;
  possible: number;
  /** earned/possible × 100, or null when there is nothing graded yet. */
  percent: number | null;
  /** `percent` scaled to the assignment component's max (e.g. 84% → 8/10), or
   *  null when percent is null. This is what "Apply" writes. */
  suggestedMark: number | null;
  /** The assignment-component mark currently stored on the SubjectResult (null =
   *  nothing applied yet), and the row's publish status, so the UI shows drift. */
  appliedMark: number | null;
  resultStatus: string | null;
  /**
   * Did this pupil actually do any of the work — one attempt, or one graded
   * submission?
   *
   * A non-attempt counts as 0 out of full weight in the TABLE, which is how a
   * teacher sees who has not done it. It must not be written to a report card by
   * a bulk press: that is an automated score penalty on a child (Golden Rule
   * #8), it cannot be told apart from "absent" or "joined late", and it
   * OVERWROTE marks the teacher had entered by hand. Applying to a pupil with no
   * work is still possible — by naming them explicitly, which makes the zero a
   * decision somebody took.
   */
  participated: boolean;
}

/** The teacher's "pull LMS scores into the report card" table for one
 *  (class, subject, term). */
export interface LmsGradebookDto {
  classId: string;
  subjectId: string;
  subjectName: string;
  termId: string;
  termName: string;
  /** The assignment component's maximum (the CA slice LMS scores map onto). */
  componentMax: number;
  rows: LmsGradeRowDto[];
  /** Present on the response to an APPLY; absent when simply reading the table. */
  outcome?: GradesheetPushOutcome;
}

/** One entry in an LMS content item's version history (staff-only). The body
 *  snapshot stays server-side; the list carries just the metadata. */
export interface LmsRevisionDto {
  id: string;
  contentId: string;
  version: number;
  title: string;
  authorName: string;
  note: string | null;
  createdAt: Date;
}

/** Live/virtual classroom. */
// Subset of MeetingProvider (see meeting-link.ts) — Teams included so an LMS
// live class can use the same providers as staff / parent-teacher meetings.
export type LiveProvider = "ZOOM" | "MEET" | "TEAMS" | "JITSI" | "OTHER";
export type LiveStatus = "SCHEDULED" | "LIVE" | "ENDED" | "CANCELLED";

/** A scheduled live class session. The `joinUrl` is NOT in the list payload —
 *  it is returned only by the join endpoint (which also records attendance). */
export interface LmsLiveSessionDto {
  id: string;
  classId: string;
  /** The class this was taught to, named — the listing spans courses, so a row
   *  carrying only an id tells the reader nothing. */
  className: string | null;
  /** The COURSE. Null for a form period or an assembly, which are real sessions
   *  with no subject. */
  subjectId: string | null;
  subjectName: string | null;
  /** The TOPIC — "Photosynthesis", where the subject is "Biology". */
  title: string;
  provider: LiveProvider;
  startsAt: Date;
  durationMinutes: number;
  status: LiveStatus;
  hostName: string;
  /** Derived server-side: whether the join window is currently open. */
  joinable: boolean;
  /** Host/staff only: number of students who have joined (0 for others). */
  attendeeCount: number;
  createdAt: Date;

  /**
   * Is there a recording to play?
   *
   * Derived, never the key: the storage key is the one thing that must not
   * cross the wire, because a key plus any signature is a link. Playback is a
   * separate POST that mints a short-lived inline URL and audits who watched.
   */
  hasRecording: boolean;
  recordingSizeBytes: number | null;
  recordingUploadedAt: Date | null;
  /** When the bytes are due to be purged — shown so a pupil revising knows how
   *  long they have, rather than finding it gone. */
  recordingExpiresAt: Date | null;
  /** Set once the sweep has removed them. A recording that was DELETED and one
   *  that never existed are different facts, and only one needs explaining. */
  recordingRemovedAt: Date | null;
}

/** A page of live sessions across every course the caller can see. */
export interface LmsLiveSessionPageDto {
  rows: LmsLiveSessionDto[];
  /** Sessions matching the filter, not the page — a cap with no count is how a
   *  reader mistakes a page for the record. */
  total: number;
  page: number;
  pageSize: number;
  /**
   * Narrowed to the subjects the reader OFFERS? Same three values, same
   * meaning, as on the per-class panel — and here for the same reason. The
   * panel was given this and the diary was not, which is the sibling asymmetry
   * this repo records more often than any other: one of two screens showing the
   * same rows under the same rule, and only one of them able to say so.
   */
  narrowedToMySubjects: boolean | null;
}

/**
 * One class's live-session panel.
 *
 * Not a page: the panel shows the most recent slice and points at the diary
 * (/live-classes) for the rest, which pages, searches and date-filters the same
 * table in SQL. It still carries the TOTAL, because a capped list that cannot
 * say what it left out reads as the whole record.
 */
export interface LmsClassLiveSessionsDto {
  rows: LmsLiveSessionDto[];
  /** Sessions this reader may see in this class — not the number shown. */
  total: number;
  /**
   * Is this list narrowed to the subjects the reader OFFERS?
   *
   * `null` — the rule does not apply to this reader (staff, or a guardian, who
   * has no subject selection of their own).
   * `true` — narrowed: these are their subjects.
   * `false` — the rule applies but nothing narrowed, because no term is current
   * or their selection is not approved yet. The screen must say so: a pupil
   * seeing every subject cannot otherwise tell that from "you take them all",
   * and a fail-open nobody is told about is a silent one.
   */
  narrowedToMySubjects: boolean | null;
}

/** One student's join record for a live session (host/staff view). */
export interface LmsLiveAttendanceDto {
  studentId: string;
  studentName: string;
  joinedAt: Date;
}

/** xAPI (Tin Can) — the allow-listed verbs the LRS accepts. */
export type XapiVerb =
  | "experienced"
  | "completed"
  | "passed"
  | "failed"
  | "attempted"
  | "answered"
  | "progressed";

export interface XapiResult {
  score?: number | null;
  max?: number | null;
  success?: boolean | null;
  completion?: boolean | null;
  /** Free-form response / detail (kept short). */
  response?: string | null;
}

/** One stored xAPI learning statement (the LRS record, read side). */
/**
 * A page of the Learning Record Store.
 *
 * The LRS is APPEND-ONLY — the app role holds INSERT and SELECT and no DELETE —
 * and statements are emitted automatically on every completion and quiz, so it
 * grows with a class's whole history. A capped newest-first list therefore made
 * the oldest records unreachable by any query the product offered, on the one
 * table whose entire purpose is to BE the queryable record.
 */
export interface XapiStatementPageDto {
  items: XapiStatementDto[];
  /** Matching the filter, not the page. */
  total: number;
  page: number;
  pageSize: number;
}

export interface XapiStatementDto {
  id: string;
  actorId: string;
  actorName: string;
  verb: XapiVerb;
  objectId: string;
  objectName: string;
  classId: string | null;
  result: XapiResult;
  storedAt: Date;
}

/** An achievement badge a teacher awarded to a student (positive recognition). */
export interface LmsAwardDto {
  id: string;
  classId: string;
  studentId: string;
  studentName: string;
  /** A key from LMS_BADGES; the web resolves its icon/label. */
  badge: string;
  note: string | null;
  awardedByName: string;
  createdAt: Date;
}

/** A module/unit that groups a class's content into an ordered learning path. */
export interface LmsModuleDto {
  id: string;
  classId: string;
  title: string;
  orderIndex: number;
  /** Items unlock one after another for a pupil. */
  sequential: boolean;
  /** A quiz counts as done at this percent; null = any attempt. */
  passPercent: number | null;
}

/** Per-class learning analytics for a teacher (staff-of-class only). All figures
 *  are SIGNALS for human review — never an automated verdict (Golden Rule #8). */
export interface LmsAnalyticsDto {
  classId: string;
  studentCount: number;
  publishedContent: number;
  contentByType: { type: LmsContentType; count: number }[];
  /** Average completion % across enrolled students, and how many finished all. */
  completion: { avgPercent: number; fullyComplete: number };
  quizzes: {
    contentId: string;
    title: string;
    studentsAttempted: number;
    /** Pupils this quiz was set for (the denominator for studentsAttempted). */
    setFor: number;
    /** Average of each attempting student's best score %, or null if none yet. */
    avgPercent: number | null;
  }[];
  assignments: {
    contentId: string;
    title: string;
    submitted: number;
    /** Pupils this assignment was set for (the denominator for submitted). */
    setFor: number;
    graded: number;
    avgPercent: number | null;
  }[];
  live: { sessions: number; totalJoins: number };
  /** Per-student engagement roll-up + a composite %; low values flag students a
   *  teacher may want to check on (a signal, not a penalty). */
  engagement: {
    studentId: string;
    studentName: string;
    completed: number;
    quizzesTaken: number;
    assignmentsSubmitted: number;
    liveJoined: number;
    engagementPercent: number;
  }[];
}

/** Teacher's per-class completion overview ("who's done what"). */
export interface ClassProgressDto {
  /** Number of PUBLISHED content items in the class (the denominator). */
  totalPublished: number;
  /** `total` = released items SET FOR THIS PUPIL (work for some pupils only
   *  counts only for them). */
  students: { studentId: string; studentName: string; completed: number; total: number }[];
}

/** A presigned URL envelope (upload or download). */
export interface LmsPresignDto {
  url: string;
  expiresInSeconds: number;
}

/** A pupil's file-answer upload: the signed URL, and the KEY the work is then
 *  handed in with (the server checks it is one minted for this pupil and this
 *  assignment, and checks the bytes behind it). */
export interface LmsSubmissionPresignDto extends LmsPresignDto {
  key: string;
}

/**
 * A recording upload's presign — the shared one plus the KEY.
 *
 * Its own type rather than a field added to `LmsPresignDto`, which a dozen
 * other callers consume and none of them need. The key comes back because
 * `confirm` names it, and the server then checks it is one IT minted for THIS
 * school and THIS session — so the client saying which object it uploaded is
 * not the same as the client choosing which object to attach.
 */
export interface LmsRecordingPresignDto {
  url: string;
  key: string;
  expiresInSeconds: number;
}

/** The result of auto-grading a quiz attempt. */
export interface QuizAttemptResultDto {
  score: number;
  total: number;
  /** Per-question correctness, in question order (objective questions only). */
  correct: boolean[];
  /** Attempts the student has used, and the cap (for multi-attempt quizzes). */
  attemptsUsed?: number;
  maxAttempts?: number;
  /** True if the quiz has essay questions still awaiting a teacher's marking. */
  pendingManual?: boolean;
}

/** One essay question within an attempt, for a teacher to mark. */
export interface QuizEssayAnswerDto {
  questionId: string;
  prompt: string;
  answer: string;
  points: number;
  grade: number | null;
}

/** A student's quiz attempt as seen by a grading teacher (essays to mark). */
export interface QuizAttemptGradeDto {
  attemptId: string;
  studentId: string;
  studentName: string;
  attemptNo: number;
  status: "GRADED" | "PENDING_MANUAL";
  /** Auto (objective) score, current effective score, and full total. */
  autoScore: number;
  score: number;
  total: number;
  essays: QuizEssayAnswerDto[];
}

export interface ForumPostDto {
  id: string;
  authorName: string;
  body: string;
  createdAt: Date;
}

// =============================================================================
// What a push to the gradesheet actually did
// =============================================================================
// Marks reach a report card from three places — a CBT paper's exam total, an
// LMS/assessment aggregate, and a teacher typing them — and the two automatic
// ones must answer for themselves in the SAME words. They did not:
//
//   * the CBT push counted every candidate it recorded and skipped, and said
//     WHY it skipped each one;
//   * the LMS push looped with no guard at all, so the first pupil the grading
//     service refused — one whose marks were away at head-teacher review, or who
//     had left the class — aborted the whole press AFTER writing everyone before
//     them. The teacher saw one pupil's error and had no way to learn that
//     eleven marks had already landed.
//
// And neither reported the consequence that actually reaches a family: applying
// a mark to an ALREADY-PUBLISHED result reverts it to DRAFT, which withdraws
// that subject from live report cards until it goes through head-teacher →
// principal approval again. The push said "recorded"; nobody said "and this
// subject has come off the report cards until it is re-approved".
//
// One shape, used by both, so the two buttons can never drift again.
export interface GradesheetPushOutcome {
  /** Candidates whose mark was written. */
  recorded: number;
  /** Candidates deliberately or unavoidably passed over. */
  skipped: number;
  /**
   * Results that were PUBLISHED and are now DRAFT again because this push
   * changed their marks. Reported because it is invisible otherwise and it is
   * the part a parent notices.
   */
  revertedFromPublished: number;
  /** Why the skipped ones were skipped — never just how many. */
  reasons: {
    awaitingApproval: number;
    notInClass: number;
    unmarked: number;
    failed: number;
  };
}

/** What a piece of work is, for ONE pupil, as their guardian (or teacher) sees it. */
export type ChildWorkState = "TO_DO" | "OVERDUE" | "SUBMITTED" | "MARKED" | "DONE" | "MISSED" | "LOCKED";

export interface ChildWorkItemDto {
  id: string;
  classId: string;
  className: string;
  type: LmsContentType;
  title: string;
  dueAt: string | null;
  state: ChildWorkState;
  /** A quiz's counting score, or an assignment's counting mark, with its max. */
  score: number | null;
  outOf: number | null;
  late: boolean;
  penaltyPercent: number;
  feedback: string | null;
  locked: string | null;
  /** The handed-in submission, so a guardian can open the attached file. */
  submission: { id: string; fileName: string | null } | null;
}

/** A guardian's view of ONE child's coursework. Not a to-do for the parent:
 *  the work is the child's; this is what the parent can see of it. */
export interface ChildWorkDto {
  studentId: string;
  studentName: string;
  counts: Record<ChildWorkState, number>;
  items: ChildWorkItemDto[];
  /** Fewer items than exist were returned (newest kept); `counts` cover only
   *  what was returned, and the screen says so. */
  truncated: boolean;
}

/** One topic's mastery for one pupil: marks earned of marks available. */
export interface MasteryCellDto {
  earned: number;
  possible: number;
  /** Rounded percent, or null where the pupil has attempted nothing on it. */
  percent: number | null;
}

export interface MasteryTopicDto {
  topicId: string;
  topic: string;
  week: number;
  /** The average over pupils with evidence on this topic, or null. */
  classPercent: number | null;
  /** How many questions (across the class's quizzes) test it. */
  questionCount: number;
}

/** Topic mastery for a class-subject-term — a SIGNAL for re-teaching, never a
 *  grade (Golden Rule #8). */
export interface MasteryReportDto {
  classId: string;
  subjectId: string;
  termId: string;
  topics: MasteryTopicDto[];
  pupils: Array<{ studentId: string; studentName: string; cells: Record<string, MasteryCellDto> }>;
  /** Questions with no topic (in a quiz with none either) — counted nowhere,
   *  and said, so an empty grid is not mistaken for "nothing was tested". */
  untaggedQuestions: number;
}
