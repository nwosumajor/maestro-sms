// =============================================================================
// WHEN AN ACTION SAVED OFFLINE ACTUALLY HAPPENED.
// =============================================================================
// A gate scan or a clock-in saved on a device with no connection reaches the
// server minutes or days later. Recording it at the moment it ARRIVED would be
// wrong in exactly the way this platform has been careful about elsewhere: a
// 07:40 arrival synced at 11:00 would read as late, and one synced the next
// morning would file against the wrong day. So the device sends `occurredAt`.
//
// It is the device's claim, so it is bounded:
//   - not in the future (beyond a few minutes of clock drift — the device also
//     corrects its own clock against the server's, see web lib/offline);
//   - not older than OFFLINE_MAX_AGE_DAYS — the same seven days a register may
//     be corrected directly. Older than that is not a sync, it is a correction,
//     and corrections go through a person (the refusal says which).
// What the claim CANNOT do is grant anything: every rule that applies online
// (the term lock, the holiday calendar, the kiosk code, who may act) is still
// applied, at the claimed moment instead of now. A kiosk code in particular is
// checked against the 30-second window it claims — a time can only be claimed
// with the code that was on the display AT that time.
// =============================================================================
import { BadRequestException } from "@nestjs/common";
import { STALE_REGISTER_DAYS } from "@sms/types";

export const OFFLINE_MAX_AGE_DAYS = STALE_REGISTER_DAYS;
export const OFFLINE_FUTURE_SKEW_MS = 5 * 60_000;
/** A claim this much older than its arrival was recorded OFFLINE (a desk now
 *  sends `occurredAt` on every scan, online too, so a duplicate can be told
 *  apart; only a real delay is reported as offline). */
export const OFFLINE_DELAY_MS = 2 * 60_000;

/** The moment an action happened: `now` when not given, else the bounded claim. */
export function resolveOccurredAt(raw: string | null | undefined, now: Date = new Date()): { at: Date; offline: boolean } {
  if (raw == null || raw === "") return { at: now, offline: false };
  const at = new Date(raw);
  if (Number.isNaN(at.getTime())) throw new BadRequestException("occurredAt must be an ISO date-time");
  if (at.getTime() > now.getTime() + OFFLINE_FUTURE_SKEW_MS) {
    throw new BadRequestException("occurredAt is in the future — check the device's date and time");
  }
  if (now.getTime() - at.getTime() > OFFLINE_MAX_AGE_DAYS * 86_400_000) {
    throw new BadRequestException(
      `This was recorded offline more than ${OFFLINE_MAX_AGE_DAYS} days ago and can no longer be synced automatically — ask the office to record it as a correction.`,
    );
  }
  return { at, offline: now.getTime() - at.getTime() > OFFLINE_DELAY_MS };
}
