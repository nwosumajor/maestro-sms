// Parent onboarding — single and bulk, BOTH maker-checker — DTOs.
// SECURITY: a parent account is an access grant to a child's records (incl.
// medical), so no single member of staff can mint one. Whoever onboards (one
// parent or a CSV) only STAGES a batch; a DIFFERENT holder of
// `parent.import.approve` (principal / school_admin) sees every row and
// approves, and only the APPROVER receives the one-time passwords.
// A parent gets a generated one-time password (forced reset at first login,
// exactly like the SIS student import) and is linked to their children, who are
// referenced by admission number and/or email (in-tenant).

/** One row of the parent-import template (parsed from CSV client-side). */
export interface ParentImportRow {
  name: string;
  /**
   * The guardian's REAL, deliverable address — stored as `contactEmail`. Their
   * sign-in identifier is GENERATED (firstname.lastname@<slug>.com), so this is
   * never the login. Required: a guardian with no reachable address can never
   * get a password reset or a receipt.
   */
  contactEmail: string;
  phone?: string | null;
  /** Children by admission number, ";"-separated (e.g. "ADM-001;ADM-014"). */
  studentAdmissionNumbers?: string | null;
  /**
   * Children by student email, ";"-separated, merged with the admission numbers.
   * A student's own email is now a GENERATED sign-in id the school rarely knows,
   * so **admission number is the reliable way to reference a child**; this column
   * matches either the sign-in id or a student's contact email where one was set.
   */
  studentEmails?: string | null;
  /** Optional relationship label stamped on each link (e.g. "Mother"). */
  relationship?: string | null;
  /**
   * Children by user id — set ONLY by the single-parent form (picked from the
   * school's own roster). Never accepted from a CSV: the bulk boundary schema
   * does not declare it, so it is stripped there.
   */
  studentIds?: string[] | null;
}

/**
 * What APPROVING one row would do — shown to the approver BEFORE they decide,
 * computed with the same rule the approval enforces. A checker who sees only a
 * count is not checking anything.
 */
export interface ParentImportRowPreview {
  name: string;
  contactEmail: string;
  relationship: string | null;
  account:
    | { kind: "NEW" }
    | { kind: "REUSE"; name: string; signInId: string; currentChildren: string[] }
    | { kind: "REFUSED"; reason: string };
  /** Each child reference and who it resolved to; `studentName: null` = no pupil matched. */
  children: Array<{ ref: string; studentName: string | null }>;
}

export interface ParentImportSummary {
  total: number;
  /** Emails not already in use (a parent account will be created on approval). */
  newCount: number;
  /** Emails already present (the existing account is reused, not recreated). */
  duplicateCount: number;
  /** Populated after approval. */
  created?: number;
  /** Existing accounts reused (linked without a new account/credential). */
  reused?: number;
  /** ParentChild links created across all rows. */
  linked?: number;
  /** Referenced students that could not be found in the school. */
  unmatchedStudents?: number;
  errors?: number;
}

/** One created account's one-time credential (shown ONCE, never persisted). */
export interface ParentCredential {
  name: string;
  email: string;
  tempPassword: string;
}

export interface ParentImportBatchDto {
  id: string;
  status: string;
  uploadedById: string;
  reviewedById: string | null;
  rowCount: number;
  summary: ParentImportSummary | null;
  reviewNote: string | null;
  createdAt: Date;
  /** Who staged it, by name — the approver must know whose request this is. */
  uploadedByName?: string | null;
  /** ONLY on `GET /admin/parents/import/:id` for a PENDING batch. */
  preview?: ParentImportRowPreview[];
  /** ONLY on the approve response: each NEWLY created parent's temp password. */
  credentials?: ParentCredential[];
  /** ONLY on the approve response: each row that was NOT applied, and why. */
  rowErrors?: string[];
}

// --- The guardian directory: every parent and the children linked to them ---

/** A child as the directory shows it under their guardian. */
export interface GuardianDirectoryChildDto {
  id: string;
  name: string;
  /** The relationship recorded on the link ("Mother", "Guardian"), if any. */
  relationship: string | null;
  admissionNumber: string | null;
  /** Their ACTIVE class, or null when they are on no class's roll. */
  className: string | null;
  /** The pupil's account status — a leaver stays linked, and says so. */
  status: string;
}

export interface GuardianDirectoryEntryDto {
  id: string;
  name: string;
  /** What they sign in with. */
  signInId: string;
  /** Where mail actually reaches them — null when nowhere (see deliverableEmail). */
  email: string | null;
  phone: string | null;
  status: string;
  children: GuardianDirectoryChildDto[];
}

/** `GET /admin/parents/directory` — one page, plus totals no filter narrows. */
export interface GuardianDirectoryPageDto {
  items: GuardianDirectoryEntryDto[];
  /** Parents matching THIS search/filter. */
  total: number;
  page: number;
  pageSize: number;
  /** Which parents this page lists (see GuardianDirectoryView in the API). */
  view: "CURRENT" | "ALL" | "UNLINKED";
  /** Every parent account in the school, whatever the search. */
  allParents: number;
  /** Parents with at least one linked child still at the school. */
  currentParents: number;
  /** Parent accounts with no child linked — usually an onboarding left half done. */
  unlinkedParents: number;
}
