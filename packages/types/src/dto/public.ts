// Public (pre-auth) website DTOs: the school directory + onboarding intake.

/** A school as shown in the public directory (no tenant data). */
/**
 * A PAGE of the public school directory.
 *
 * `listSchools` returned EVERY active school, unpaged and unsearchable, on an
 * UNAUTHENTICATED endpoint — and the page rendered all of them. Measured at
 * 5,003 schools: **678 KB and a 631 ms render**, the slowest page in the
 * application by an order of magnitude, growing linearly with the fleet. The
 * route's own comment conceded the shape ("an unlimited caller drives a findMany
 * over every ACTIVE school on every request") and answered it with a rate limit,
 * which bounds how OFTEN it can be paid, not what it costs.
 *
 * It is also the wrong product: a family looking for one school cannot scroll
 * five thousand. The control a reader uses has to reach past the cap, so the
 * search runs in SQL and the total says what is not shown.
 */
export interface PublicSchoolPageDto {
  items: PublicSchoolDto[];
  /** Every school matching the query — not the length of `items`. */
  total: number;
  page: number;
  pageSize: number;
}

/** Schools per page of the public directory. */
export const PUBLIC_SCHOOL_PAGE_SIZE = 50;

export interface PublicSchoolDto {
  id: string;
  name: string;
  slug: string;
  /** Admission-form fee in MINOR UNITS (0 = free) — shown to applicants before
   *  they apply. Minor units are not always hundredths: read it with
   *  `currency` below, never by dividing by 100. */
  admissionFormFeeMinor: number;
  /** The school's own currency (ISO 4217). Null = the platform's home currency.
   *  Without it this page rendered every school's fee as naira, on the one
   *  screen a family reads BEFORE deciding whether they can afford to apply. */
  currency: string | null;
}

/** Shared vocab for the public onboarding intake — one source for the form's
 *  selects AND the API's validation, so they can never drift. */
export const ONBOARDING_SCHOOL_TYPES = [
  "PRIMARY",
  "SECONDARY",
  "PRIMARY_AND_SECONDARY",
  "TERTIARY",
  "OTHER",
] as const;
export type OnboardingSchoolType = (typeof ONBOARDING_SCHOOL_TYPES)[number];

export const ONBOARDING_CONTACT_ROLES = [
  "PROPRIETOR",
  "PRINCIPAL",
  "SCHOOL_ADMINISTRATOR",
  "IT_STAFF",
  "OTHER",
] as const;
export type OnboardingContactRole = (typeof ONBOARDING_CONTACT_ROLES)[number];

/** A prospective principal's request to put their school on the platform. */
export interface OnboardingRequestDto {
  id: string;
  schoolName: string;
  contactName: string;
  contactEmail: string;
  contactPhone: string | null;
  /** The principal, when the requester is somebody else (null otherwise):
   *  pre-fills the principal's real email at provisioning. */
  principalName: string | null;
  principalEmail: string | null;
  /** Proprietor/owner — may differ from the day-to-day contact. */
  ownerName: string | null;
  ownerPhone: string | null;
  desiredSlug: string | null;
  /** Requested tier + add-on module keys — a wish recorded at intake; the
   *  operator decides the real plan/modules at provisioning. */
  desiredPlan: string | null;
  desiredModules: string[] | null;
  /** School profile (requester-supplied sales-qualifying detail). */
  schoolType: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  country: string | null;
  website: string | null;
  studentCount: number | null;
  staffCount: number | null;
  contactRole: string | null;
  currentSystem: string | null;
  /** Referral code the requester quoted (raw; resolved at provisioning). */
  referralCode: string | null;
  /**
   * The commissioned partner who introduced this school, if any.
   *
   * Stored on the request since the agent programme shipped and carried in no
   * DTO, so the operator reviewing the queue could not tell an agent-attributed
   * lead from an organic one — and the agent programme pays on exactly this.
   * Separate from `referralCode`: a referral is school-to-school and earns both
   * a free term; an agent is paid commission. A request can carry both.
   */
  agentCode: string | null;
  notes: string | null;
  status: string;
  reviewNote: string | null;
  createdAt: Date;
}
