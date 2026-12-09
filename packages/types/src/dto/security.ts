// Security (privilege elevation / recertification / audit) response DTOs.

export interface PrivilegeGrantDto {
  id: string;
  userId: string;
  permission: string;
  reason: string;
  status: string;
  breakGlass: boolean;
  requestedById: string;
  expiresAt: Date | null;
  createdAt: Date;
}

export interface RecertificationDto {
  roles: { name: string; permissions: string[] }[];
  /** Accounts holding a role BEYOND the non-staff baseline — the access a
   *  recertification is actually about. A pupil who also holds a staff role is
   *  here; a pupil who is only a pupil is not. */
  assignments: { id: string; name: string; email: string; roles: string[] }[];
  /** How many accounts were left out by that rule, so the page can SAY so
   *  rather than quietly present a shorter list as the whole school. */
  baselineAccountsExcluded: number;
  activeElevations: { id: string; permission: string; reason: string; breakGlass: boolean }[];
}

export interface SecurityAnomaliesDto {
  breakGlassCount: number;
  topMedicalReaders: { actorName: string; count: number }[];
  /**
   * Sign-in trouble over the same window.
   *
   * The platform locks an account PERMANENTLY on the third failure, and until
   * these events were recorded (#187) an operator reactivating one had nothing
   * to say why it locked. Recording them was only half the job: a signal nobody
   * is shown is not a signal, so they surface here beside break-glass, which is
   * where someone is already looking for exactly this kind of thing.
   */
  lockedOutCount: number;
  /** Accounts with the most failed attempts in the window, worst first. */
  topFailedLogins: { actorName: string; count: number; locked: boolean }[];
}

export interface AuditLogRowDto {
  id: string;
  action: string;
  entity: string;
  entityId: string;
  /** Who did it — so the screen can narrow to that person's actions. */
  actorId: string;
  actorName: string;
  createdAt: Date;
}

/** People matching a name, for the audit log's "by person" filter — capped,
 *  with the total, so a short list never pretends to be everyone. Any member
 *  of the school (staff, pupil or guardian): all of them appear as actors. */
export interface AuditActorSearchDto {
  items: Array<{ id: string; name: string }>;
  total: number;
}

/** A page of audit rows + an opaque keyset cursor for the next page (null when
 *  the last page has been reached). */
export interface AuditLogPageDto {
  entries: AuditLogRowDto[];
  nextCursor: string | null;
}

/**
 * Where a person's mail — and above all their PASSWORD RESET link — goes.
 *
 * `signInId` is what they type at the sign-in box, and for most accounts it is
 * NOT a mailbox (`admin@<slug>.school`, `adams.james@<slug>.com`,
 * `owner@sms.platform`). `recoveryEmail` is the real address they confirmed.
 * `resetGoesTo` is computed by the ONE rule the reset uses
 * (`passwordResetAddress`), so the screen cannot promise a destination the
 * reset would not use; null means a forgotten password cannot be reset by
 * email at all.
 */
export interface RecoveryEmailStatusDto {
  signInId: string;
  recoveryEmail: string | null;
  resetGoesTo: string | null;
  /**
   * Where school notices, receipts and alerts are emailed — the SAME rule the
   * delivery worker uses (`deliverableEmail`). Usually equal to `resetGoesTo`,
   * but not always: a reset prefers a sign-in ID that is itself a mailbox,
   * while notices prefer the saved address. Shown separately so the screen
   * never promises one destination for both when they differ.
   */
  noticesGoTo: string | null;
  /** True for every role but student (pupils' mail goes to their guardians). */
  needed: boolean;
}

/** A school administrator's view of whether a member can recover their own
 *  account — the address itself is not shown, only whether one exists. */
export interface MemberRecoveryEmailDto {
  userId: string;
  name: string;
  signInId: string;
  hasResetAddress: boolean;
}
