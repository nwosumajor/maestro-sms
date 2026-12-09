// =============================================================================
// Invite tokens — one-time "set your password" links for provisioned accounts
// =============================================================================
// Signed HS256 with the same AUTH_SECRET the session tokens use (one secret, one
// trust root). A token is scoped by `purpose: "invite"` so a session JWT can
// never be replayed here.
//
// // GOTCHA: this comment used to add "and vice versa — the API pins algorithms
// + checks the purpose", and the vice versa was NOT true. `verifyToken` accepted
// `sub` for `userId` and checked no marker, so an invite token — seven days, in
// a URL, in somebody's inbox — authenticated as a SESSION: live, it returned
// 403 rather than 401 on a permission-gated route, and `GET /auth/refresh`
// handed back the target's full roles and 56 permissions. `verifyToken` now
// refuses any token carrying a `purpose` or `typ` claim at all, so the property
// this line asserts is enforced in both directions rather than in one.
//
// Single-use is enforced at ACCEPT time, and it takes TWO facts. The account
// must not have set a password (passwordChangedAt IS NULL) AND the token must
// carry the account's CURRENT `tempPasswordSetAt` (`tps`), stamped at mint.
//
// SECURITY (findings F20/F24/F43, Claude Security scan 2026-10-14): the first
// fact alone is MUTABLE — an operator password reset and a platform-staff
// re-issue both set passwordChangedAt back to null, which brought every invite
// minted in the last seven days back to life, including one already USED, so a
// forwarded or leaked old link could overwrite the operator's fresh temp
// password. Every credential event stamps a NEW `tempPasswordSetAt`, and accept
// clears it, so binding to it does for invites what `pca` does for resets: a
// reset or re-issue really does supersede every earlier link.

import { createHash } from "node:crypto";
import jwt from "jsonwebtoken";
import { signingKey, verifyHs256 } from "./secrets";

const INVITE_PURPOSE = "invite";
const INVITE_TTL = "7d";
const RESET_PURPOSE = "pwreset";
const RESET_TTL = "30m";

/**
 * `tempPasswordSetAt` is REQUIRED, not defaulted: it is the account's credential
 * epoch at the moment of minting, and a default would mint links that outlive
 * the next reset — the defect this binding exists to close.
 */
export function mintInviteToken(userId: string, schoolId: string, tempPasswordSetAt: Date | null): string {
  return jwt.sign(
    { sub: userId, school_id: schoolId, purpose: INVITE_PURPOSE, tps: tempPasswordSetAt?.getTime() ?? 0 },
    signingKey(),
    { algorithm: "HS256", expiresIn: INVITE_TTL },
  );
}

export interface VerifiedInvite {
  userId: string;
  schoolId: string;
  /** The credential epoch the link was minted for; null on a pre-binding token. */
  tps: number | null;
  /** Issued-at, in ms — used only to judge a pre-binding token. */
  iatMs: number;
}

/** Returns the invite's subject, or null for ANY invalid/expired/wrong-purpose
 *  token (callers answer with one generic error — never leak which check failed). */
export function verifyInviteToken(token: string): VerifiedInvite | null {
  try {
    const payload = verifyHs256(token);
    if (payload.purpose !== INVITE_PURPOSE) return null;
    const userId = payload.sub as string | undefined;
    const schoolId = payload.school_id as string | undefined;
    if (!userId || !schoolId) return null;
    const tps = typeof payload.tps === "number" ? payload.tps : null;
    const iatMs = typeof payload.iat === "number" ? payload.iat * 1000 : 0;
    return { userId, schoolId, tps, iatMs };
  } catch {
    return null;
  }
}

/**
 * May THIS invite still set the password of an account in THIS state?
 *
 * A bound token must name the account's current epoch exactly. A token minted
 * before binding existed (no `tps`, still inside its 7 days at deploy) is
 * judged by its issue time instead: it is honoured only if it was issued no
 * earlier than the account's current temp credential, so a reset or re-issue
 * after it was minted kills it just the same. (`iat` has one-second
 * resolution, hence the second's grace.) An account with no epoch at all
 * predates the column and keeps the old rule.
 */
export function inviteStillLive(
  invite: VerifiedInvite,
  account: { passwordChangedAt: Date | null; tempPasswordSetAt: Date | null },
): boolean {
  if (account.passwordChangedAt !== null) return false;
  const epoch = account.tempPasswordSetAt?.getTime() ?? 0;
  if (invite.tps !== null) return invite.tps === epoch;
  if (epoch === 0) return true;
  return invite.iatMs >= epoch - 999;
}

// --- Forgot-password reset tokens -------------------------------------------
// Same signing root, DIFFERENT purpose (an invite can't reset an existing
// password and vice versa), short 30-minute TTL. Single-use is enforced by
// binding the token to the password's CURRENT change-timestamp (`pca`): the
// moment the reset lands, passwordChangedAt moves and the token is dead — as is
// every previously-issued reset link for that account.

export function mintPasswordResetToken(
  userId: string,
  schoolId: string,
  passwordChangedAt: Date | null,
): string {
  return jwt.sign(
    { sub: userId, school_id: schoolId, purpose: RESET_PURPOSE, pca: passwordChangedAt?.getTime() ?? 0 },
    signingKey(),
    { algorithm: "HS256", expiresIn: RESET_TTL },
  );
}

export function verifyPasswordResetToken(
  token: string,
): { userId: string; schoolId: string; pca: number } | null {
  try {
    const payload = verifyHs256(token);
    if (payload.purpose !== RESET_PURPOSE) return null;
    const userId = payload.sub as string | undefined;
    const schoolId = payload.school_id as string | undefined;
    const pca = payload.pca;
    if (!userId || !schoolId || typeof pca !== "number") return null;
    return { userId, schoolId, pca };
  } catch {
    return null;
  }
}

// --- Recovery-email confirmation tokens -------------------------------------
// A new recovery email takes effect only when the link sent TO it is opened,
// so a typo cannot silently redirect every future reset link to a stranger,
// and an address nobody reads cannot be confirmed. The pending address rides
// the SIGNED token (no table): the token goes to that address, whose owner
// already knows it. `prev` binds the link to the account's CURRENT recovery
// email (a digest, not the address), so any change — including confirming a
// different link — kills every earlier one.
const RECOVERY_PURPOSE = "recovery";
const RECOVERY_TTL = "24h";

/** A short digest of the current recovery email ("" when there is none). */
export function recoveryEmailDigest(current: string | null | undefined): string {
  const v = (current ?? "").trim().toLowerCase();
  return createHash("sha256").update(`recovery:${v}`).digest("hex").slice(0, 24);
}

export function mintRecoveryEmailToken(
  userId: string,
  schoolId: string,
  newAddress: string,
  currentRecoveryEmail: string | null,
): string {
  return jwt.sign(
    { sub: userId, school_id: schoolId, purpose: RECOVERY_PURPOSE, addr: newAddress, prev: recoveryEmailDigest(currentRecoveryEmail) },
    signingKey(),
    { algorithm: "HS256", expiresIn: RECOVERY_TTL },
  );
}

export function verifyRecoveryEmailToken(
  token: string,
): { userId: string; schoolId: string; address: string; prev: string } | null {
  try {
    const payload = verifyHs256(token);
    if (payload.purpose !== RECOVERY_PURPOSE) return null;
    const userId = payload.sub as string | undefined;
    const schoolId = payload.school_id as string | undefined;
    const address = payload.addr;
    const prev = payload.prev;
    if (!userId || !schoolId || typeof address !== "string" || !address || typeof prev !== "string") return null;
    return { userId, schoolId, address, prev };
  } catch {
    return null;
  }
}
