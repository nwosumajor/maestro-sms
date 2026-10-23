// SIS (student profile / contacts / medical) response DTOs. Superset shapes:
// the display pages read all fields; the edit forms read a subset (Partial<…>).

export interface StudentProfileDto {
  studentId: string;
  admissionNumber: string | null;
  dateOfBirth: Date | null;
  gender: string | null;
  phone: string | null;
  email: string | null;
  addressLine1: string | null;
  city: string | null;
  state: string | null;
  country: string | null;
  postalCode: string | null;
  /**
   * WHERE THIS PUPIL IS NOW, and who is responsible for them.
   *
   * DERIVED from the one ACTIVE enrolment, never stored on the profile. A
   * denormalised `currentClassId` would have to be rewritten by promotion,
   * demotion, transfer, withdrawal and the bulk importers — six writers for one
   * fact, which is how a pupil comes to show last year's class for ever. The
   * promotion batch already closes the old enrolment and opens the new one, so
   * deriving it means the profile is correct the moment a batch is approved and
   * cannot drift afterwards.
   *
   * NULL is a real state and a different one in each case: `currentClass` null
   * means the pupil is on the roll but not placed in a class, and `supervisor`
   * null means the class has no form teacher — measured on the demo school, 30
   * of its classes have none. Both are worth seeing rather than rendering blank.
   */
  currentClass: { id: string; name: string; room: string | null } | null;
  /** The class's form teacher. Null when none is assigned, or when the person
   *  assigned has LEFT — a supervisor who has exited is not who to contact. */
  supervisor: { id: string; name: string } | null;
  /** Set when a supervisor IS named on the class but is no longer active, so the
   *  screen can say "no longer at the school" instead of silently showing none. */
  supervisorLeft: boolean;
}

export interface MedicalRecordDto {
  bloodGroup: string | null;
  allergies: string | null;
  conditions: string | null;
  medications: string | null;
  dietaryNotes: string | null;
  notes: string | null;
}

export interface ContactDto {
  id: string;
  name: string;
  relationship: string;
  phone: string;
  email: string | null;
  priority: number;
}

// =============================================================================
// SIS profile completion + review
// =============================================================================
// A bulk-imported pupil starts with a name and nothing else. These states drive
// the "finish your profile" loop: the pupil (or their parent) fills it in, submits
// it, their CLASS SUPERVISOR checks it, and the SCHOOL ADMIN approves.
//
// The pupil is nudged until it is SUBMITTED — not until APPROVED, because the wait
// after that is on staff, and nagging someone for work they cannot do is noise.

export const SIS_PROFILE_STATUSES = [
  "INCOMPLETE",
  "SUBMITTED",
  "CHANGES_REQUESTED",
  "APPROVED",
] as const;
export type SisProfileStatus = (typeof SIS_PROFILE_STATUSES)[number];

/**
 * Fields a pupil must supply before the profile counts as complete. Deliberately
 * the identity/contact minimum a school needs to operate — medical and emergency
 * contacts are handled separately (they are sensitive and staff-owned).
 */
export const SIS_REQUIRED_PROFILE_FIELDS = [
  "dateOfBirth",
  "gender",
  "phone",
  "addressLine1",
  "city",
  "state",
] as const;
export type SisRequiredField = (typeof SIS_REQUIRED_PROFILE_FIELDS)[number];

/**
 * The half of a profile the FAMILY is the authority on — and so the only half a
 * pupil or parent may write (`student.profile.self`). The admission number and
 * the office's notes are the SCHOOL's; a family save never touches them. Every
 * field `SIS_REQUIRED_PROFILE_FIELDS` demands is here, so a family can finish
 * the profile it is reminded about (the type below fails to compile if not).
 */
export const SIS_FAMILY_PROFILE_FIELDS = [
  "dateOfBirth",
  "gender",
  "phone",
  "email",
  "addressLine1",
  "addressLine2",
  "city",
  "state",
  "country",
  "postalCode",
] as const;
export type SisFamilyField = (typeof SIS_FAMILY_PROFILE_FIELDS)[number];
/** Compile-time: a required field the family cannot fill in is an error here. */
export const FAMILY_CAN_FINISH_A_PROFILE: Exclude<SisRequiredField, SisFamilyField> extends never ? true : never = true;

/** The family's save: absent = keep, null or "" = clear. */
export type SisFamilyProfileInput = Partial<Record<SisFamilyField, string | null>>;

/** Pure: which required fields are still blank. Empty array = complete. */
export function missingProfileFields(
  profile: Partial<Record<SisRequiredField, unknown>> | null | undefined,
): SisRequiredField[] {
  if (!profile) return [...SIS_REQUIRED_PROFILE_FIELDS];
  return SIS_REQUIRED_PROFILE_FIELDS.filter((f) => {
    const v = profile[f];
    return v === null || v === undefined || (typeof v === "string" && v.trim() === "");
  });
}

/** The pupil's own view of what is left to do. */
export interface SisCompletionDto {
  status: string;
  missing: string[];
  complete: boolean;
  /** Set when a reviewer sent it back, so the pupil knows what to change. */
  reviewNote: string | null;
  submittedAt: Date | null;
  /** Set once the class supervisor passed it: SUBMITTED then means "with the
   *  school office" rather than "with the class supervisor". */
  supervisorReviewedAt: Date | null;
  approvedAt: Date | null;
}

/** One pupil whose profile the caller may fill in — themself, or one of their
 *  children — with what is on it now and where it stands. */
export interface MyProfileDto {
  studentId: string;
  studentName: string;
  admissionNumber: string | null;
  className: string | null;
  /** The family's fields as stored (dateOfBirth as YYYY-MM-DD). */
  fields: Record<SisFamilyField, string | null>;
  completion: SisCompletionDto;
}

// -----------------------------------------------------------------------------
// The profile review queue
// -----------------------------------------------------------------------------
// The chain is: the pupil (or their parent) SUBMITS, the class SUPERVISOR checks
// it, then a school admin APPROVES. Each of those endpoints acts on one named
// pupil — which is fine once you know which pupil, and useless before. Nothing
// listed what was waiting, so the two review stages had no way in at all.
//
// One row per pupil awaiting the CALLER's action, with the stage stated so a
// single screen can serve both reviewers without asking them which they are.
export interface ProfileReviewRowDto {
  studentId: string;
  studentName: string;
  className: string | null;
  /** SUPERVISOR — waiting on the class supervisor's check.
   *  ADMIN — checked, waiting on a school admin's approval. */
  stage: "SUPERVISOR" | "ADMIN";
  submittedAt: Date | null;
  supervisorReviewedAt: Date | null;
}

// =============================================================================
// Who a pupil's parent actually is
// =============================================================================
// `parent_child` has always driven the things that MATTER — who receives the
// absence alert, the fee notice, the report card; whose /family page shows this
// child; which invoices a parent may open. The class page can create a link.
//
// Nothing could read one back. A teacher, a principal or an HR clerk looking at
// a pupil could not see which parent account was attached, or how to reach them.
// The emergency contacts on the SIS record are a different thing: those are
// people to telephone, entered as free text. This is the ACCOUNT the system is
// actually sending things to, and when a family says "we never got the invoice"
// it is the first question anyone asks.
export interface StudentGuardianDto {
  /** The parent's user id — the account, not a contact card. */
  id: string;
  name: string;
  /** The address notices really go to (a generated login identifier is not one). */
  email: string | null;
  phone: string | null;
  /** False when the account cannot receive email — the usual cause of "we were never told". */
  reachableByEmail: boolean;
}

/** How many profiles one screen of the review queue carries. */
export const PROFILE_REVIEW_PAGE_SIZE = 50;

/**
 * A page of the profile review queue, and how many are waiting in all.
 *
 * The queue was `take: 500` with no page and no total, and the service's own
 * comment beside it already said why that matters: "At the start of a term a
 * large school submits far more than 500 at once."
 *
 * Measured on a secondary of 1,200 who all submitted at term start, which is
 * exactly what the product asks families to do: 1,200 waiting, 500 shown, as a
 * bare array. The ordering is oldest-first, so the RIGHT ones were on screen —
 * but the last row was dated eight days before the newest submission, and a
 * reviewer who cleared the screen had nothing to tell them that 700 more were
 * behind it.
 */
export interface ProfileReviewPageDto {
  items: ProfileReviewRowDto[];
  /** Waiting on this reviewer in all — not the page. */
  total: number;
  page: number;
  pageSize: number;
}
