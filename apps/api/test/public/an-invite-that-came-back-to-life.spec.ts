// =============================================================================
// A used or superseded invite link stays dead
// =============================================================================
// Findings F20/F24/F43 (Claude Security scan 2026-10-14). An invite was
// single-use only while `passwordChangedAt IS NULL` — and an operator password
// reset and a platform-staff re-issue both set it back to null, reviving every
// invite minted in the last seven days, including one already USED. A
// forwarded or leaked old link could then overwrite the operator's fresh temp
// password. Invites are now bound to the account's `tempPasswordSetAt`, which
// every credential event re-stamps and accept clears.
// =============================================================================

process.env.AUTH_SECRET = "invite-binding-spec-secret-0123456789abcdef";

import jwt from "jsonwebtoken";
import { inviteStillLive, mintInviteToken, verifyInviteToken } from "../../src/auth/invite";
import { SecurityService } from "../../src/security/security.service";

const U = "11111111-1111-1111-1111-111111111111";
const S = "22222222-2222-2222-2222-222222222222";

describe("an invite is bound to the credential it was issued for", () => {
  const issued = new Date("2026-10-01T09:00:00Z");
  const token = verifyInviteToken(mintInviteToken(U, S, issued))!;

  it("is live for the account it was minted for", () => {
    expect(inviteStillLive(token, { passwordChangedAt: null, tempPasswordSetAt: issued })).toBe(true);
  });

  it("is dead once used (a password was set)", () => {
    expect(inviteStillLive(token, { passwordChangedAt: new Date(), tempPasswordSetAt: null })).toBe(false);
  });

  it("STAYS dead when an operator reset sets passwordChangedAt back to null (F20/F24)", () => {
    // The reset stamps a NEW tempPasswordSetAt; the old link names the old one.
    const afterReset = { passwordChangedAt: null, tempPasswordSetAt: new Date("2026-10-03T12:00:00Z") };
    expect(inviteStillLive(token, afterReset)).toBe(false);
  });

  it("an earlier link is superseded by a re-issue, even if never used (F43)", () => {
    const reissued = new Date("2026-10-02T08:00:00Z");
    expect(inviteStillLive(token, { passwordChangedAt: null, tempPasswordSetAt: reissued })).toBe(false);
    const fresh = verifyInviteToken(mintInviteToken(U, S, reissued))!;
    expect(inviteStillLive(fresh, { passwordChangedAt: null, tempPasswordSetAt: reissued })).toBe(true);
  });

  it("a pre-binding token (no tps) is judged by when it was issued", () => {
    const legacy = (iat: number) =>
      verifyInviteToken(jwt.sign({ sub: U, school_id: S, purpose: "invite", iat }, process.env.AUTH_SECRET!, { algorithm: "HS256" }))!;
    const epoch = new Date("2026-10-05T10:00:00Z");
    // Issued after the current temp credential: still good.
    expect(inviteStillLive(legacy(epoch.getTime() / 1000 + 60), { passwordChangedAt: null, tempPasswordSetAt: epoch })).toBe(true);
    // Issued BEFORE a later reset: dead.
    expect(inviteStillLive(legacy(epoch.getTime() / 1000 - 3600), { passwordChangedAt: null, tempPasswordSetAt: epoch })).toBe(false);
  });
});

describe("an active second factor cannot be replaced by enrolling again (F5/F7)", () => {
  it("refuses enrol while MFA is on, and writes nothing", async () => {
    const update = jest.fn();
    const svc = Object.assign(Object.create(SecurityService.prototype) as object, {
      db: {
        runAsTenant: async (_c: unknown, fn: (tx: unknown) => unknown) =>
          fn({ user: { findUnique: async () => ({ email: "t@x", mfaEnabled: true }), update } }),
      },
      audit: { record: jest.fn() },
    }) as unknown as SecurityService;
    await expect(svc.enrollMfa({ schoolId: S, userId: U, roles: ["teacher"], permissions: [] })).rejects.toThrow(/already on/);
    expect(update).not.toHaveBeenCalled();
  });
});
