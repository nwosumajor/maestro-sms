// What a console is told about a lock — `lockStatus` (auth/lockout.ts). The raw
// `locked` flag stays set on an EXPIRED temporary lock until the next sign-in
// attempt, so a console reading it showed "locked" for an account that was not.
import { BASE_LOCK_MS, lockStatus } from "../../src/auth/lockout";

const now = Date.parse("2026-10-16T12:00:00Z");
const at = (msAgo: number) => new Date(now - msAgo);

describe("lockStatus", () => {
  it("a temporary lock in force says when it lifts", () => {
    expect(lockStatus({ locked: true, failedLoginCount: 3, lockedUntil: at(60_000) }, false, now)).toEqual({
      locked: true,
      releasesAt: new Date(now - 60_000 + BASE_LOCK_MS),
      permanent: false,
    });
  });

  it("an EXPIRED temporary lock is not a lock, whatever the flag says", () => {
    expect(lockStatus({ locked: true, failedLoginCount: 3, lockedUntil: at(BASE_LOCK_MS + 1) }, false, now).locked).toBe(false);
  });

  it("the 10th failure's lock is permanent and has no release time", () => {
    expect(lockStatus({ locked: true, failedLoginCount: 10, lockedUntil: at(9e9) }, false, now)).toEqual({
      locked: true,
      releasesAt: null,
      permanent: true,
    });
  });

  it("a super_admin's lock is never permanent", () => {
    expect(lockStatus({ locked: true, failedLoginCount: 12, lockedUntil: at(60_000) }, true, now).permanent).toBe(false);
  });
});
