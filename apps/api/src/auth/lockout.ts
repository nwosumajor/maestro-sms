// =============================================================================
// Account lockout — ONE policy for every place a credential is checked
// =============================================================================
// Security findings F6, F18, F19 (Claude Security scan 2026-10-14, MEDIUM).
//
// F6: three wrong passwords locked any account PERMANENTLY, and the lock was
// checked before the password — so anybody who knew an email could lock that
// person out for good with three requests, and only the platform operator
// could undo it. The decision taken (2026-10-16): a TEMPORARY lock that grows.
//
//   failures 3, 6, 9   -> locked 15 min, 30 min, 60 min (each starts at the failure)
//   failures >= 10     -> locked until the operator unlocks it, or the owner
//                         completes a password reset (proof of the mailbox)
//   a quiet 24 hours   -> the count starts again from zero
//   super_admin        -> always 15 min, never permanent (the owner is the one
//                         account able to unlock everybody else)
//
// A stranger now needs ten guesses spread over hours to reach the permanent
// stage, and even then the real owner recovers it themselves by resetting.
//
// F18/F19: a wrong 2FA code at login, a wrong password at step-up, and a wrong
// current password at change-password counted NOTHING, so each was a guessing
// oracle with no limit. They all count against this same counter now.
// =============================================================================

import type { AuditLogService, TenantTx } from "../integrity/integrity.foundation";

export const LOCK_EVERY = 3;
export const PERMANENT_AFTER = 10;
export const BASE_LOCK_MS = 15 * 60 * 1000;
export const SUPER_ADMIN_LOCK_MS = BASE_LOCK_MS;
export const FAILURE_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface LockFields {
  failedLoginCount: number | null | undefined;
  locked: boolean | null | undefined;
  /** When the CURRENT lock began (what the operator console shows). */
  lockedUntil: Date | null | undefined;
  lastFailedLoginAt?: Date | null | undefined;
}

/** How long a lock reached at `fails` failures lasts; null = until cleared by a person. */
export function lockDurationMs(fails: number, isSuperAdmin: boolean): number | null {
  if (isSuperAdmin) return SUPER_ADMIN_LOCK_MS;
  if (fails >= PERMANENT_AFTER) return null;
  const step = Math.max(1, Math.floor(fails / LOCK_EVERY));
  return BASE_LOCK_MS * 2 ** (step - 1);
}

/** Is this account locked RIGHT NOW? An expired temporary lock is not. */
export function lockActive(u: LockFields, isSuperAdmin: boolean, now = Date.now()): boolean {
  if (!u.locked) return false;
  const duration = lockDurationMs(u.failedLoginCount ?? 0, isSuperAdmin);
  if (duration === null) return true;
  // A lock with no start time cannot be timed out; treat it as held.
  if (!u.lockedUntil) return true;
  return now - u.lockedUntil.getTime() < duration;
}

/**
 * What a person reading a console should be told about a lock: is it in force
 * NOW, does it lift on its own (and when), or does somebody have to clear it.
 * The raw `locked` flag says none of that — an expired temporary lock keeps it
 * set until the next sign-in attempt.
 */
export function lockStatus(
  u: LockFields,
  isSuperAdmin: boolean,
  now = Date.now(),
): { locked: boolean; releasesAt: Date | null; permanent: boolean } {
  if (!lockActive(u, isSuperAdmin, now)) return { locked: false, releasesAt: null, permanent: false };
  const duration = lockDurationMs(u.failedLoginCount ?? 0, isSuperAdmin);
  if (duration === null || !u.lockedUntil) return { locked: true, releasesAt: null, permanent: true };
  return { locked: true, releasesAt: new Date(u.lockedUntil.getTime() + duration), permanent: false };
}

/** The state after one more failure. Pure, so every caller computes it identically. */
export function afterFailure(
  u: LockFields,
  isSuperAdmin: boolean,
  now = Date.now(),
): { failedLoginCount: number; locked: boolean; lockedUntil: Date | null; lastFailedLoginAt: Date; nowLocked: boolean } {
  const stale = u.lastFailedLoginAt ? now - u.lastFailedLoginAt.getTime() > FAILURE_WINDOW_MS : false;
  const fails = (stale ? 0 : (u.failedLoginCount ?? 0)) + 1;
  const nowLocked = fails >= PERMANENT_AFTER && !isSuperAdmin ? true : fails % LOCK_EVERY === 0;
  return {
    failedLoginCount: fails,
    locked: nowLocked,
    lockedUntil: nowLocked ? new Date(now) : null,
    lastFailedLoginAt: new Date(now),
    nowLocked,
  };
}

/** Is `userId` a super_admin? (The one role whose lock is never permanent.) */
export async function isSuperAdminUser(tx: TenantTx, userId: string): Promise<boolean> {
  return Boolean(
    await tx.userRole.findFirst({ where: { userId, role: { name: "super_admin" } }, select: { id: true } }),
  );
}

/**
 * Record one failed credential check: bump the counter, maybe lock, and audit —
 * in the SAME transaction, so the record and the state it describes agree.
 *
 * The caller must COMMIT this (return a status and throw outside the
 * transaction), or the failure is rolled back along with the refusal and the
 * guess was free — the defect F19 described.
 */
export async function recordCredentialFailure(
  tx: TenantTx,
  audit: AuditLogService,
  input: { userId: string; schoolId: string; action: "auth.login.failed" | "auth.mfa.failed" | "auth.stepup.failed" | "auth.password.change.failed" },
): Promise<{ nowLocked: boolean }> {
  const u = await tx.user.findUnique({
    where: { id: input.userId },
    select: { failedLoginCount: true, locked: true, lockedUntil: true, lastFailedLoginAt: true },
  });
  if (!u) return { nowLocked: false };
  const superAdmin = await isSuperAdminUser(tx, input.userId);
  const next = afterFailure(u, superAdmin);
  await tx.user.update({
    where: { id: input.userId },
    data: {
      failedLoginCount: next.failedLoginCount,
      locked: next.locked,
      lockedUntil: next.lockedUntil,
      lastFailedLoginAt: next.lastFailedLoginAt,
    },
  });
  const duration = lockDurationMs(next.failedLoginCount, superAdmin);
  await audit.record(
    {
      actorId: input.userId,
      action: next.nowLocked ? "auth.account.locked" : input.action,
      entity: "user",
      entityId: input.userId,
      schoolId: input.schoolId,
      metadata: {
        failedLoginCount: next.failedLoginCount,
        locked: next.nowLocked,
        cause: input.action,
        ...(next.nowLocked ? { lockMinutes: duration === null ? null : duration / 60000, permanent: duration === null } : {}),
      },
    },
    tx,
  );
  return { nowLocked: next.nowLocked };
}
