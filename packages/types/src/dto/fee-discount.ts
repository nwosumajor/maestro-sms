// Standing discount + credit note DTOs (finance stage 3). Server form: Date
// fields are `Date`; the web consumes `Serialized<…>`. Money is integer minor
// units in `currency`; a percentage is basis points.

import type { StudentDiscountStatusValue, StudentDiscountTypeValue } from "../fee-discount";

export interface StudentDiscountDto {
  id: string;
  studentId: string;
  studentName: string;
  discountType: StudentDiscountTypeValue;
  amountMinor: number | null;
  percentBp: number | null;
  maxAmountMinor: number | null;
  currency: string;
  /** Null = every item on the bill. */
  categoryId: string | null;
  categoryName: string | null;
  sessionId: string;
  sessionName: string;
  /** Null = every term of the session. */
  termId: string | null;
  termName: string | null;
  reason: string;
  /** What the request rests on, checked when it was raised — "shares a
   *  guardian with Ada Obi", "guardian Mr Obi is on the staff". Null for a
   *  type that needs no check. */
  evidence: string | null;
  status: StudentDiscountStatusValue;
  requestedById: string;
  requestedByName: string | null;
  approvalRequestId: string | null;
  /** The approval request's own state while PENDING_APPROVAL — REVISION_REQUESTED
   *  means the approver sent it back, and it can then be withdrawn. */
  approvalState: string | null;
  approvedByName: string | null;
  approvedAt: Date | null;
  endedAt: Date | null;
  endedByName: string | null;
  endReason: string | null;
  /** Bills it has actually been applied to. */
  appliedCount: number;
  createdAt: Date;
  /** What the CALLER may do with it now. */
  can: { withdraw: boolean; end: boolean };
}

export interface StudentDiscountPageDto {
  items: StudentDiscountDto[];
  /** Matching the filter — not the page. */
  total: number;
  page: number;
  pageSize: number;
  /** Per-status counts over the whole school, independent of the filter. */
  counts: Record<StudentDiscountStatusValue, number>;
}

/** Pupils on roll matching a name — the request form's picker. Searched on
 *  the server and capped, with the TOTAL, so "not on roll" and "one of the
 *  ones not shown" never read alike. */
export interface DiscountPupilSearchDto {
  items: Array<{ id: string; name: string }>;
  total: number;
}

/** Everything the request form offers, in one finance-scoped read. (Pupils
 *  are searched, not listed: see `DiscountPupilSearchDto`.) */
export interface StudentDiscountOptionsDto {
  sessions: Array<{ id: string; name: string; isCurrent: boolean; terms: Array<{ id: string; name: string; isCurrent: boolean }> }>;
  categories: Array<{ id: string; name: string; active: boolean }>;
  /** Current staff — for a staff-child discount whose staff member has no
   *  guardian link to the pupil. The general user directory needs
   *  `class.write`, which the finance roles do not hold. */
  staff: Array<{ id: string; name: string }>;
  /** The school's own currency — what an amount is entered in. */
  currency: string;
}
