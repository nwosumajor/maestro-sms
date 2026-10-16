// =============================================================================
// Documents a school ASKS somebody for — and what came back
// =============================================================================
// Two things a school collects before a person joins it: a pupil's birth
// certificate and last report card at admission, a new teacher's CV and
// certificates at hire. Same shape both times — a list of what is expected, a
// file supplied by somebody who does NOT yet have an account, a human check,
// then attachment to the permanent record.
//
// WHAT IS EXPECTED IS DATA, NOT CODE. Schools differ, and the difference is not
// interesting: one wants an immunisation card, another a transfer letter, a
// third a state-of-origin certificate. Those are rows in `document_requirement`,
// not enum members and not a deploy — the same posture as roles, permissions and
// the mobile-money coverage table. What lives here is the STARTING SET a school
// gets on day one, which it is then free to edit.
// =============================================================================

/** Which onboarding a requirement belongs to. */
export const REQUIREMENT_SCOPES = ["STUDENT_ADMISSION", "STAFF_ONBOARDING"] as const;
export type RequirementScope = (typeof REQUIREMENT_SCOPES)[number];

/**
 * Who a submission is about.
 *
 * The first two exist BEFORE the person does — an applicant has no user row, and
 * that is the entire reason submissions are not written straight into the
 * Document Vault. Admissions is deliberately quarantined from student data; a
 * file supplied by a family the school may yet reject must not sit among
 * enrolled pupils' records. On acceptance it is PROMOTED, and the subject
 * becomes the pupil or the staff member.
 */
export const SUBMISSION_SUBJECTS = ["ADMISSION_APPLICATION", "APPLICANT", "STUDENT", "STAFF"] as const;
export type SubmissionSubject = (typeof SUBMISSION_SUBJECTS)[number];

/**
 * PENDING  — metadata written, the browser is uploading to storage.
 * UPLOADED — the object is confirmed present (a HEAD, not a promise).
 * VERIFIED — a person looked at it and accepted it.
 * REJECTED — a person looked at it and did not (reason recorded, resubmit allowed).
 * WAIVED   — the school has decided it will never arrive and that is all right.
 *
 * WAIVED is why `storageKey` is nullable. A birth certificate lost in a flood,
 * with a statutory declaration accepted instead, is an ordinary week in a
 * school office; without it a registrar's outstanding list can never reach zero
 * and stops being read. It is a recorded decision, not a delete.
 */
export const SUBMISSION_STATUSES = [
  "PENDING",
  "UPLOADED",
  "VERIFIED",
  "REJECTED",
  "WAIVED",
  // The file was erased at the subject's request. The ROW stays — it is the
  // record that the school once held this and no longer does — but the bytes
  // are gone and the requirement is no longer met.
  "ERASED",
] as const;
export type SubmissionStatus = (typeof SUBMISSION_STATUSES)[number];

/** Statuses that SATISFY a requirement — i.e. stop it being outstanding. */
/**
 * Statuses that mean the school HAS the document.
 *
 * `ERASED` is deliberately not among them. A right-to-erasure approval clears
 * the bytes, and the checklist went on reporting the requirement as satisfied —
 * so a school's own paperwork screen said it held a child's birth certificate it
 * had itself erased, while clicking the row answered "This submission has no
 * file". Two surfaces disagreeing about one fact.
 *
 * The requirement returning to OUTSTANDING is the truthful state. What it must
 * not do is read as "the family never sent it", which is why the status is its
 * own value and the screen labels it — a signal for a human to decide whether
 * to ask again, not an instruction to chase (Golden Rule #8's posture).
 */
export const SATISFYING_STATUSES: readonly SubmissionStatus[] = ["UPLOADED", "VERIFIED", "WAIVED"];

/**
 * What a browser may hand us.
 *
 * Parents photograph certificates on a phone; candidates send a PDF. Anything
 * else is refused at the presign, and the magic bytes are checked again on the
 * way in — a Content-Type is a claim by the uploader, not a fact.
 */
export const ACCEPTED_UPLOAD_TYPES = ["application/pdf", "image/jpeg", "image/png"] as const;
export type AcceptedUploadType = (typeof ACCEPTED_UPLOAD_TYPES)[number];

/**
 * What a TEACHER may upload as a recording of their own live class.
 *
 * Deliberately NOT added to `ACCEPTED_UPLOAD_TYPES`: that list is what a member
 * of the PUBLIC may attach to an admission or a job application, and widening it
 * would let a parent send a video where a birth certificate belongs. Identifying
 * a file and ACCEPTING one are different questions, and each feature answers the
 * second for itself.
 *
 * One type, not a family. Every browser plays H.264 MP4; accepting `.mov`,
 * `.mkv` and `.webm` besides would mean a pupil whose recording simply does not
 * play, with nothing on screen saying why.
 */
export const RECORDING_UPLOAD_TYPES = ["video/mp4"] as const;
export type RecordingUploadType = (typeof RECORDING_UPLOAD_TYPES)[number];

/**
 * Every type the magic-byte sniffer can NAME — the union of what any feature
 * accepts, which is not itself a permission to upload anything.
 */
export const SNIFFABLE_UPLOAD_TYPES = [...ACCEPTED_UPLOAD_TYPES, ...RECORDING_UPLOAD_TYPES] as const;
export type SniffableUploadType = (typeof SNIFFABLE_UPLOAD_TYPES)[number];

/** Per-file ceiling. A phone photo is 2–5 MB; a scanned multi-page PDF larger. */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/**
 * A lesson PDF (LMS material). Larger than a document because a teacher's
 * slide deck exported to PDF often is. ONE figure for the presign, the confirm
 * and the screen — it was written three times, in the service, the screen and
 * a gate that parsed it out of the service's source.
 */
export const MAX_MATERIAL_BYTES = 25 * 1024 * 1024;

/** A pupil's file answer to an assessment — same reasoning, same figure. */
export const MAX_SUBMISSION_FILE_BYTES = 25 * 1024 * 1024;

/** What a pupil may hand in as a file answer — the server's boundary and the
 *  upload screen read this one list. */
export const SUBMISSION_FILE_TYPES = [
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "text/plain",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
] as const;

/**
 * A recording's own ceiling. Stated here so the presign, the confirm and the
 * screen all read one figure.
 *
 * SIZED AGAINST WHAT A TEACHER ACTUALLY PRODUCES, not against a round number.
 * A double lesson is the worst realistic case, so the arithmetic is per two
 * hours of what the tools a school already uses emit:
 *
 *   Zoom 720p, shared screen / slides   ~0.7 GB
 *   Zoom 720p, camera on a speaker      ~1.4 GB
 *   Zoom 480p                           ~0.5 GB
 *   OBS / screen recorder at 1080p      ~2.2 GB
 *
 * 1.5 GB accepts every 720p recording of a double lesson with a little
 * headroom, and refuses the 1080p screen-recorder dump — which is the right
 * refusal for a second reason: 2.2 GB is over an hour of uploading on a 5 Mbps
 * line, so a cap that admitted it would mostly produce abandoned PUTs.
 *
 * A 500 MB ceiling was considered and is too small to be usable: it works out
 * at 0.56 Mbps for two hours and refuses even 480p, so the commonest outcome
 * would be a teacher who cannot attach the lesson they just recorded.
 *
 * THIS IS NOT WHAT CONTROLS THE STORAGE BILL. A per-file cap bounds one
 * upload; the bill is the COUNT — roughly 1,560 recordings a year for a
 * 60-class secondary — and that is bounded by `recordingExpiresAt` and the
 * retention sweep, which clears a session's recordings at the end of the
 * academic session. Lower this figure to make uploads smaller; change the
 * retention window to make the bill smaller.
 */
export const MAX_RECORDING_BYTES = 1536 * 1024 * 1024;

/**
 * The ONE wording for "that recording is too big", because the presign and the
 * confirm both refuse and a refusal must name the way out — a teacher told
 * only a number has no idea what to change. Written once so the two doors
 * cannot drift apart.
 */
export function recordingTooLargeMessage(sizeBytes: number): string {
  const gb = (n: number) => (n / 1024 / 1024 / 1024).toFixed(1);
  return (
    `That recording is ${gb(sizeBytes)} GB and the limit is ${gb(MAX_RECORDING_BYTES)} GB. ` +
    `Record at 720p rather than 1080p — a two-hour lesson then comes to about a gigabyte — ` +
    `or upload the lesson in two halves as separate sessions.`
  );
}

/** How long a family's upload link stays good. Admissions paperwork is slow —
 *  a birth certificate may need a trip to a registry office. */
export const UPLOAD_TOKEN_TTL_DAYS = 30;

/**
 * How many files one application or one person may have against it.
 *
 * The public upload link is a capability anybody holding it can use repeatedly,
 * and every use costs a row and an object in the bucket. Rate limiting slows
 * that down; this bounds it. Forty is far more than a family will ever send and
 * far less than a nuisance needs.
 */
export const MAX_SUBMISSIONS_PER_SUBJECT = 40;

/** How long a REJECTED application's supplied files are kept before the sweep
 *  removes them. They are a minor's identity documents belonging to a family
 *  the school turned down; keeping them indefinitely is the thing to avoid. */
export const REJECTED_SUBMISSION_RETENTION_DAYS = 90;

export type RequirementSeed = {
  key: string;
  label: string;
  description: string;
  mandatory: boolean;
  needsExpiry: boolean;
};

/**
 * The starting list for a new school. EDITABLE — every one of these is a row the
 * school may retitle, make optional or switch off, and it may add its own.
 *
 * Deliberately short. A long mandatory list at admission is how a school ends up
 * holding documents it never looks at, and how a family gives up half way.
 */
export const DEFAULT_STUDENT_ADMISSION_REQUIREMENTS: readonly RequirementSeed[] = [
  {
    key: "birth_certificate",
    label: "Birth certificate",
    description: "Or a sworn declaration of age where a certificate is unavailable.",
    mandatory: true,
    needsExpiry: false,
  },
  {
    key: "previous_report_card",
    label: "Last report card from previous school",
    description: "The most recent term or year available. Not required for a first-time entrant.",
    mandatory: false,
    needsExpiry: false,
  },
  {
    key: "transfer_certificate",
    label: "Transfer or leaving certificate",
    description: "From the previous school, where the pupil is transferring in.",
    mandatory: false,
    needsExpiry: false,
  },
  {
    key: "passport_photograph",
    label: "Passport photograph",
    description: "A recent head-and-shoulders photograph for the pupil's record and ID card.",
    mandatory: true,
    needsExpiry: false,
  },
  {
    key: "immunisation_record",
    label: "Immunisation record",
    description: "Where the school or the regulator requires one.",
    mandatory: false,
    needsExpiry: false,
  },
];

export const DEFAULT_STAFF_ONBOARDING_REQUIREMENTS: readonly RequirementSeed[] = [
  {
    key: "cv",
    label: "Curriculum vitae",
    description: "The CV supplied with the application is carried over automatically.",
    mandatory: true,
    needsExpiry: false,
  },
  {
    key: "academic_certificate",
    label: "Highest academic certificate",
    description: "Degree, diploma or equivalent, as awarded.",
    mandatory: true,
    needsExpiry: false,
  },
  {
    key: "teaching_licence",
    label: "Teaching licence or professional registration",
    description: "Where the role requires one. Carries an expiry date.",
    mandatory: false,
    needsExpiry: true,
  },
  {
    key: "identity_document",
    label: "Government identity document",
    description: "National ID, passport or driver's licence.",
    mandatory: true,
    needsExpiry: true,
  },
  {
    key: "reference_letter",
    label: "Reference letter",
    description: "From a previous employer or professional referee.",
    mandatory: false,
    needsExpiry: false,
  },
];

export function defaultRequirements(scope: RequirementScope): readonly RequirementSeed[] {
  return scope === "STUDENT_ADMISSION"
    ? DEFAULT_STUDENT_ADMISSION_REQUIREMENTS
    : DEFAULT_STAFF_ONBOARDING_REQUIREMENTS;
}

/**
 * What is still outstanding for one subject.
 *
 * PURE, and derived rather than stored — the alternative is a per-subject
 * checklist that drifts the moment a requirement is edited, and a registrar
 * reading a list that no longer matches what the school asks for. A requirement
 * switched off stops being outstanding everywhere, at once.
 *
 * A REJECTED submission does NOT satisfy: telling a family "received" for a
 * photograph of somebody's thumb is how a file passes review empty.
 */
/**
 * A document that has EXPIRED no longer satisfies anything.
 *
 * A requirement can be marked `needsExpiry`, and a verifier records the date it
 * runs out. Nothing looked at it: `status` alone decided, so an immunisation
 * record that lapsed two years ago went on ticking its requirement off for ever,
 * and the checklist a registrar reads said the school held a valid one.
 *
 * Same shape as the ERASED status one layer over in this module — a document the
 * school no longer has counted as held — and the same rule the STAFF document
 * sweep already applies to a certificate: valid THROUGH the day it names, so the
 * comparison is `expiresAt < today` and never `<=`, against the SCHOOL's day
 * rather than the server's UTC one.
 *
 * `asAt` is REQUIRED. A default of `new Date()` would be the UTC-day bug this
 * repo has now recorded on eleven surfaces, and a required parameter is a search
 * for every caller.
 */
export function isExpired(
  submission: { expiresAt?: Date | string | null },
  asAt: Date,
): boolean {
  if (!submission.expiresAt) return false;
  const on = new Date(submission.expiresAt);
  if (Number.isNaN(on.getTime())) return false;
  return on.getTime() < asAt.getTime();
}

export function outstandingRequirements<
  R extends { id: string; key: string; label: string; mandatory: boolean; active: boolean },
  S extends { requirementId: string | null; status: SubmissionStatus; expiresAt?: Date | string | null },
>(requirements: readonly R[], submissions: readonly S[], asAt: Date): R[] {
  const satisfied = new Set(
    submissions
      .filter((s) => s.requirementId && SATISFYING_STATUSES.includes(s.status) && !isExpired(s, asAt))
      .map((s) => s.requirementId as string),
  );
  return requirements.filter((r) => r.active && !satisfied.has(r.id));
}

/** The one-line summary a dashboard shows. `missingMandatory` is the number that
 *  should ever be chased; the rest is context. */
export function submissionProgress<
  R extends { id: string; key: string; label: string; mandatory: boolean; active: boolean },
  S extends { requirementId: string | null; status: SubmissionStatus; expiresAt?: Date | string | null },
>(
  requirements: readonly R[],
  submissions: readonly S[],
  asAt: Date,
): { required: number; satisfied: number; missingMandatory: number; complete: boolean } {
  const active = requirements.filter((r) => r.active);
  const outstanding = outstandingRequirements(requirements, submissions, asAt);
  const missingMandatory = outstanding.filter((r) => r.mandatory).length;
  return {
    required: active.length,
    satisfied: active.length - outstanding.length,
    missingMandatory,
    // COMPLETE means nothing MANDATORY is missing — an optional immunisation
    // record must not keep a pupil's file looking unfinished for ever.
    complete: missingMandatory === 0,
  };
}

/** S3 Standard list price (USD per GB-month, eu-west-1) used to ESTIMATE what a
 *  school's files cost to keep. An upper bound — older documents move to
 *  Glacier Instant Retrieval at roughly a fifth of this. */
export const STORAGE_LIST_PRICE_USD_PER_GB_MONTH = 0.023;
