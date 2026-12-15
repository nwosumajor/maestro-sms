// Result of resolving a scanned ID-card code (uniqueId) within one school.
// Roster-level only — never medical or other sensitive PII.
export interface MemberScanDto {
  userId: string;
  uniqueId: string;
  name: string;
  /** Primary role label, e.g. "student", "teacher". */
  role: string;
  /** For students: their admission number and class, when available. */
  admissionNumber: string | null;
  className: string | null;
  /** ACTIVE / DISABLED etc — so a gate desk sees a revoked card. */
  status: string;
}

// Result of RECORDING a scan action (POST). Carries the resolved member plus
// what the scan did, so the desk shows immediate confirmation.
export interface ScanRecordResultDto {
  member: MemberScanDto;
  purpose: string;
  recorded: true;
  /** For CHECK_IN of a student: the class they were marked present in, or a
   *  reason it could not be marked (e.g. not enrolled). Null for other purposes. */
  attendanceMarkedClass: string | null;
  /** What the scan WROTE on the register — PRESENT, or LATE when the pupil
   *  arrived after the resumption time + grace. Null when it wrote nothing
   *  (not a pupil, no class, no school today, or already marked). The desk must
   *  not say "present" of a pupil it just marked late. */
  attendanceStatus: "PRESENT" | "LATE" | null;
  attendanceNote: string | null;
}

/**
 * The scan desk's OFFLINE list: every ACTIVE member of the school, so a desk
 * whose connection drops can still say WHO it just scanned. Roster-level fields
 * only — exactly what one online scan shows, never medical or contact details.
 * Rows are tuples to keep a large school's list small on the wire:
 * [code, name, role, admissionNumber, classIndex] — classIndex points into
 * `classes` (−1 = none).
 */
export interface ScanDirectoryDto {
  generatedAt: Date;
  classes: string[];
  members: Array<[string, string, string, string | null, number]>;
}
