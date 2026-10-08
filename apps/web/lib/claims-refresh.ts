// The two pieces of session-claims revalidation that are pure, kept apart from
// lib/auth.ts so tests drive the REAL code — importing lib/auth boots Auth.js,
// which needs a request scope, and the old test re-implemented the memo instead
// (a test of a copy says nothing about the original).

/**
 * The refresh interval, in seconds — 600 unless a POSITIVE number is given.
 * // GOTCHA: `Number(v ?? 600)` read an EMPTY STRING as 0, and docker-compose
 * passes `${SESSION_CLAIMS_REFRESH_SEC:-}` — empty whenever the variable is
 * unset — so every local stack re-pulled claims on nearly every request, and a
 * fresh sign-in could be overwritten by a refresh fetched just BEFORE it. `??`
 * is blind to an empty string; an env var set to "" is not unset.
 */
export function claimsRefreshSeconds(raw: string | undefined): number {
  const n = Number(raw);
  return raw !== undefined && raw.trim() !== "" && Number.isFinite(n) && n > 0 ? n : 600;
}

/**
 * Collapse a burst of refreshes for one person into one round trip: the
 * in-flight PROMISE is stored, so parallel callers share it. Expired entries
 * are swept on each miss, and a rejected promise is dropped at once.
 *
 * NEVER OLDER THAN THE SESSION'S OWN CLAIMS (`notBefore` = the token's
 * `claimsAt`). The key names the person, not the session, so a refresh started
 * for one session can be found by another — including one that signed in a
 * moment later with NEWER claims (a module just switched on). Serving it would
 * overwrite the sign-in's answer with one fetched before it: measured, a group
 * director sent away from /group seconds after the module was enabled.
 */
export function makeBurstMemo<T>(ttlMs: number, work: (key: string) => Promise<T>, clock: () => number = Date.now) {
  const burst = new Map<string, { at: number; p: Promise<T> }>();
  return {
    call(key: string, notBefore = 0): Promise<T> {
      const now = clock();
      const hit = burst.get(key);
      if (hit && now - hit.at < ttlMs && hit.at >= notBefore) return hit.p;
      for (const [k, v] of burst) if (now - v.at >= ttlMs) burst.delete(k);
      const p = work(key);
      burst.set(key, { at: now, p });
      void p.catch(() => burst.delete(key));
      return p;
    },
    size: () => burst.size,
  };
}
