/**
 * Grace after an exam's time elapses before a late save or submit is refused.
 *
 * ONE figure for both exam systems — the CBT hall and timed assessments — so a
 * Submit pressed at 00:01 on a slow line is treated the same way in each. It was
 * a private constant in the CBT service, and the timed assessment beside it had
 * no grace at all.
 */
export const SUBMIT_GRACE_MS = 30_000;
