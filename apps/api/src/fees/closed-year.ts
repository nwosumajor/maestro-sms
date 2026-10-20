// =============================================================================
// A closed record, read a school calendar year at a time
// =============================================================================
// A list of things CLOSED only grows — reconciliation cases (7d), families'
// fee questions (8c). Read whole, its page and its COUNT grow with the school's
// age: measured at ten years, 135 ms and 79 ms counts, both scans. Read a year
// at a time, the page and the count stay the size of a year.
//
// The year is the SCHOOL's calendar year, and with none asked for it is the
// year of the most recent close — anchored on the RECORD, not on today, so a
// school that closed nothing this year still opens on a page with rows.
// =============================================================================

import { resolveRegion, schoolDateString, schoolMidnight } from "@sms/types";
import type { TenantTx } from "../integrity/integrity.foundation";

export interface ClosedYearWindow {
  year: number;
  firstYear: number;
  lastYear: number;
  /** [from, to) — the school's midnight on 1 January of `year` and of the next. */
  from: Date;
  to: Date;
}

/** `newest`/`oldest`: the latest and earliest close in the record, or null when
 *  nothing is closed (then there is no window — and nothing to list). */
export async function closedYearWindow(
  tx: TenantTx,
  schoolId: string,
  newest: Date | null | undefined,
  oldest: Date | null | undefined,
  year?: number,
): Promise<ClosedYearWindow | null> {
  if (!newest || !oldest) return null;
  const school = await tx.school.findFirst({ where: { id: schoolId }, select: { country: true, timezone: true, locale: true, currency: true, complianceRegime: true } });
  const tz = resolveRegion(school ?? {}).timezone;
  const yearOf = (d: Date) => Number(schoolDateString(tz, d).slice(0, 4));
  const y = year ?? yearOf(newest);
  return { year: y, firstYear: yearOf(oldest), lastYear: yearOf(newest), from: schoolMidnight(`${y}-01-01`, tz), to: schoolMidnight(`${y + 1}-01-01`, tz) };
}
