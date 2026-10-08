// =============================================================================
// What kind of day each date of a month is, at one school
// =============================================================================
// Read once per month view: the country's school week (from the region), the
// school's DATED terms and its holidays — the same three facts the register
// reminder decides "is today a day worth chasing" by. Every attendance calendar
// (pupil, staff, class, school) builds its cells from this, so none of them can
// call a day a school day that another calls a holiday.
// =============================================================================
import { BadRequestException } from "@nestjs/common";
import { daysOfMonth, dayKind, type DayKind, type SchoolCalendarFacts } from "@sms/types";
import type { TenantTx } from "../integrity/integrity.foundation";

const iso = (d: Date) => d.toISOString().slice(0, 10);

/** "YYYY-MM", or the month containing `today` when absent. Anything else is a 400. */
export function monthParam(month: string | undefined, today: string): string {
  if (month === undefined || month === "") return today.slice(0, 7);
  if (daysOfMonth(month).length === 0) throw new BadRequestException("month must be YYYY-MM");
  return month;
}

export async function calendarFacts(tx: TenantTx, schoolDays: readonly number[], month: string): Promise<SchoolCalendarFacts & { days: string[] }> {
  const days = daysOfMonth(month);
  const first = new Date(`${days[0]}T00:00:00.000Z`);
  const last = new Date(`${days[days.length - 1]}T00:00:00.000Z`);
  const [terms, anyDated, holidays] = await Promise.all([
    tx.term.findMany({
      where: { startDate: { not: null, lte: last }, endDate: { not: null, gte: first } },
      select: { startDate: true, endDate: true },
    }),
    tx.term.count({ where: { startDate: { not: null }, endDate: { not: null } } }),
    tx.schoolHoliday.findMany({
      where: { startDate: { lte: last }, endDate: { gte: first } },
      select: { name: true, startDate: true, endDate: true },
    }),
  ]);
  return {
    days,
    schoolDays,
    terms: terms.map((t) => ({ start: iso(t.startDate!), end: iso(t.endDate!) })),
    holidays: holidays.map((h) => ({ name: h.name, start: iso(h.startDate), end: iso(h.endDate) })),
    noTermDates: anyDated === 0,
  };
}

/** The kind of day, plus FUTURE / TODAY relative to the school's own today. */
export function columnKind(date: string, today: string, facts: SchoolCalendarFacts): { kind: DayKind | "FUTURE" | "TODAY"; noSchoolReason: string | null } {
  const k = dayKind(date, facts);
  const reason = noSchoolReason(k.kind, k.holiday);
  if (k.kind !== "SCHOOL") return { kind: k.kind, noSchoolReason: reason };
  if (date > today) return { kind: "FUTURE", noSchoolReason: null };
  if (date === today) return { kind: "TODAY", noSchoolReason: null };
  return { kind: "SCHOOL", noSchoolReason: null };
}

export function noSchoolReason(kind: DayKind, holiday?: string): string | null {
  if (kind === "WEEKEND") return "Not a school day";
  if (kind === "HOLIDAY") return holiday ? `Holiday — ${holiday}` : "Holiday";
  if (kind === "OUT_OF_TERM") return "Outside term";
  return null;
}
