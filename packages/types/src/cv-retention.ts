// =============================================================================
// CV retention — an unsuccessful candidate's CV goes six months after they were
// turned down
// =============================================================================
// A CV is a stranger's personal data, collected for one decision. A candidate
// who was HIRED keeps theirs (it is filed into their employment record at
// conversion); one still in the pipeline of an OPEN vacancy keeps theirs; one
// who was TURNED DOWN — rejected, or the vacancy closed or was filled without
// them — has it removed `CV_RETENTION_MONTHS` after the EARLIER of those two
// moments. Six months is the usual window for answering a recruitment
// complaint; after that the CV serves nobody.
//
// The CV file goes; the applicant ROW (name, email, stage) stays, so the
// recruitment record still reads.
// =============================================================================

export const CV_RETENTION_MONTHS = 6;

/** Add whole months the way Postgres does (`+ interval 'n months'`): a day past
 *  the target month's end CLAMPS to its last day (31 Aug + 6 months = 28 Feb).
 *  JS `setUTCMonth` rolls over instead (3 Mar) — and the screen promising a
 *  later date than the sweep keeps to would be a false promise. */
export function addMonthsClamped(d: Date, months: number): Date {
  const out = new Date(d);
  const day = out.getUTCDate();
  out.setUTCDate(1);
  out.setUTCMonth(out.getUTCMonth() + months);
  const last = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
  out.setUTCDate(Math.min(day, last));
  return out;
}

/** When a candidate was turned down, or null if they have not been (hired, or
 *  still in the pipeline of an open vacancy). */
export function turnedDownAt(a: {
  stage: string;
  decidedAt: Date | string | null;
  convertedUserId: string | null;
  requisitionClosedAt: Date | string | null;
}): Date | null {
  if (a.stage === "HIRED" || a.convertedUserId) return null;
  const moments = [a.stage === "REJECTED" ? a.decidedAt : null, a.requisitionClosedAt]
    .filter((x): x is Date | string => x !== null)
    .map((x) => new Date(x));
  return moments.length ? new Date(Math.min(...moments.map((m) => m.getTime()))) : null;
}

/** When this candidate's CV will be removed, or null when no rule removes it. */
export function cvRetainUntil(a: Parameters<typeof turnedDownAt>[0]): Date | null {
  const t = turnedDownAt(a);
  return t ? addMonthsClamped(t, CV_RETENTION_MONTHS) : null;
}
