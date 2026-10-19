// =============================================================================
// ONE definition of "a calendar day", shared by the API and the web.
// =============================================================================
// The API's boundary schemas build on it (apps/api/src/common/calendar-day.ts,
// which re-exports it and holds the measurements behind it). It lives here so a
// page can tell a real day from a typo BEFORE asking — `apiGet` turns any 4xx
// into null, and a page that renders null as "not found" would answer a mistyped
// period with a statement that a pupil does not exist.
// =============================================================================

export const ISO_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The years a school date can sensibly fall in. Bounded because `0000-01-01` is
 * what a broken form default looks like, not a date anybody chose — and because
 * a birth date before 1900 or an expiry after 2200 is a typo in every case this
 * product has. Generous on purpose: it is a sanity bound, not a business rule.
 */
const MIN_YEAR = 1900;
const MAX_YEAR = 2200;

/**
 * Shape AND reality. The round trip is what separates them: JavaScript rolls
 * `2026-04-31` forward to 1 May rather than refusing it, so the only reliable
 * test is whether the date we get back is the date we were given.
 */
export function isIsoDay(v: string): boolean {
  const t = (v ?? "").trim();
  if (!ISO_DAY_PATTERN.test(t)) return false;
  const year = Number(t.slice(0, 4));
  if (year < MIN_YEAR || year > MAX_YEAR) return false;
  const d = new Date(`${t}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === t;
}
