// =============================================================================
// SIS — permission constants (single source of truth)
// =============================================================================
// Coarse permissions gate the ENDPOINTS; relationship scoping (teacher-of-
// student / parent-of-child / self / school staff) narrows the ROWS in
// SisService, backstopped by RLS. Holding `student.profile.read` does NOT mean
// a teacher can read every student — only their own students.
//
// Medical permissions are the MOST restricted (Golden Rule #7): write is
// school staff only; read is school staff + the student's own guardians. Every
// medical read AND write is audit-logged in the service (Golden Rule #5).
// =============================================================================

export const SIS_PERMISSIONS = {
  /** Read a student's demographic/contact profile (rows scoped by relationship). */
  STUDENT_PROFILE_READ: "student.profile.read",
  /** Create/edit a student's profile. principal, school_admin. */
  STUDENT_PROFILE_WRITE: "student.profile.write",
  /** The pupil, or their parent, fills in the FAMILY's half of the profile
   *  (`SIS_FAMILY_PROFILE_FIELDS`) and submits it for review — their OWN
   *  record or their OWN children's, never anyone else's (404). Not
   *  `student.profile.write`, which also reaches what the SCHOOL is the
   *  authority on (the admission number, the office's notes). student, parent. */
  STUDENT_PROFILE_SELF: "student.profile.self",

  /** Read a student's emergency contacts (rows scoped by relationship). */
  STUDENT_CONTACT_READ: "student.contact.read",
  /** Add/edit/remove emergency contacts. principal, school_admin. */
  STUDENT_CONTACT_WRITE: "student.contact.write",

  /** Read a student's medical record. School staff + the student's guardians. */
  STUDENT_MEDICAL_READ: "student.medical.read",
  /** Create/edit a student's medical record. School staff only. */
  STUDENT_MEDICAL_WRITE: "student.medical.write",

  /** Stage / approve a bulk SIS student import (maker-checker: a DIFFERENT person
   *  approves). principal, school_admin, hr_manager, hr_clerk. */
  STUDENT_IMPORT: "student.import",

  /** The consolidated "my children" overview (grades / attendance / discipline /
   *  tasks / fees for LINKED children only — ParentChild-scoped). parent. */
  FAMILY_READ: "family.read",

  /** Resolve a SCANNED ID-card code (the member's uniqueId QR) to a member of
   *  the SCANNER's OWN school — for library, attendance, exam-hall and gate
   *  desks. Tenant-scoped (404 across tenants), audited. Returns roster-level
   *  info only, never medical/PII. */
  MEMBER_SCAN: "member.scan",

  /** STAGE parent/guardian onboarding — one parent or a CSV. Creates nothing
   *  by itself: every batch waits for `parent.import.approve`. principal,
   *  school_admin, junior_admin, hr_manager, hr_clerk. */
  PARENT_IMPORT: "parent.import",
  /** APPROVE a staged parent batch — the checker half. Creates the accounts and
   *  ParentChild links (an access grant to a child's records, medical included)
   *  and receives the one-time passwords. A DIFFERENT person from whoever
   *  staged it. principal + school_admin ONLY, and NON-ELEVATABLE: lending the
   *  approving half of a two-person rule removes the control. */
  PARENT_IMPORT_APPROVE: "parent.import.approve",
} as const;

export type SisPermission = (typeof SIS_PERMISSIONS)[keyof typeof SIS_PERMISSIONS];

/** Suggested role -> permission additions (spread into the foundation mapping).
 *  Teachers deliberately do NOT get medical read by default — it is the most
 *  sensitive PII; grant via a dedicated nurse role when one exists. */
export const SIS_ROLE_PERMISSIONS = {
  principal: [
    SIS_PERMISSIONS.STUDENT_PROFILE_READ,
    SIS_PERMISSIONS.STUDENT_PROFILE_WRITE,
    SIS_PERMISSIONS.STUDENT_CONTACT_READ,
    SIS_PERMISSIONS.STUDENT_CONTACT_WRITE,
    SIS_PERMISSIONS.STUDENT_MEDICAL_READ,
    SIS_PERMISSIONS.STUDENT_MEDICAL_WRITE,
  ],
  school_admin: [
    SIS_PERMISSIONS.STUDENT_PROFILE_READ,
    SIS_PERMISSIONS.STUDENT_PROFILE_WRITE,
    SIS_PERMISSIONS.STUDENT_CONTACT_READ,
    SIS_PERMISSIONS.STUDENT_CONTACT_WRITE,
    SIS_PERMISSIONS.STUDENT_MEDICAL_READ,
    SIS_PERMISSIONS.STUDENT_MEDICAL_WRITE,
  ],
  teacher: [
    SIS_PERMISSIONS.STUDENT_PROFILE_READ,
    SIS_PERMISSIONS.STUDENT_CONTACT_READ,
  ],
  parent: [
    SIS_PERMISSIONS.STUDENT_PROFILE_READ,
    SIS_PERMISSIONS.STUDENT_PROFILE_SELF,
    SIS_PERMISSIONS.STUDENT_CONTACT_READ,
    SIS_PERMISSIONS.STUDENT_MEDICAL_READ,
  ],
  student: [SIS_PERMISSIONS.STUDENT_PROFILE_READ, SIS_PERMISSIONS.STUDENT_PROFILE_SELF],
} as const;
