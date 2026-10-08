// =============================================================================
// The attendance calendar — one cell per day, and what each colour MEANS
// =============================================================================
// A month view of one pupil, one member of staff, a class or the whole school.
// The rules a cell is decided by live HERE, once, so the pupil's calendar, the
// class grid and the school board cannot disagree with each other or with the
// register board that chases missing registers.
//
// "NOT RECORDED" (grey) is a statement about the SCHOOL, never about the
// child: a school day, in term, the pupil on the roll, and no mark for them.
// It is counted beside the attendance rate, never inside it — a register
// nobody took says nothing about who was in the room.
// =============================================================================
import { isSchoolDay } from "./region";

/** Minutes after resumption that still count as on time, when a school has
 *  not set its own. */
export const DEFAULT_LATE_GRACE_MINUTES = 10;
/** A grace longer than this is not a grace period, it is a second start time. */
export const MAX_LATE_GRACE_MINUTES = 120;
/** Staff resumption when a school has set none (the clock-in kiosk's old default). */
export const DEFAULT_STAFF_RESUMPTION = "08:00";

/** "HH:MM" (24h) -> minutes after midnight, or null for anything else. */
export function hhmmMinutes(v: string | null | undefined): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec((v ?? "").trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export function effectiveGraceMinutes(v: number | null | undefined): number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= MAX_LATE_GRACE_MINUTES ? v : DEFAULT_LATE_GRACE_MINUTES;
}

/**
 * Late = arrived AFTER resumption + grace, on the school's own clock
 * (`arrivalMinutes` is minutes after the SCHOOL's local midnight). Exactly at
 * the boundary is on time. No valid resumption time -> never late: a rule the
 * school has not stated is not one the system enforces for it.
 */
export function isLateArrival(arrivalMinutes: number, resumption: string | null | undefined, graceMinutes: number | null | undefined): boolean {
  const start = hhmmMinutes(resumption);
  if (start === null) return false;
  return arrivalMinutes > start + effectiveGraceMinutes(graceMinutes);
}

/** Every calendar day of "YYYY-MM", as "YYYY-MM-DD". */
export function daysOfMonth(month: string): string[] {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!m) return [];
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const n = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return Array.from({ length: n }, (_, i) => `${m[1]}-${m[2]}-${String(i + 1).padStart(2, "0")}`);
}

export type DayKind = "SCHOOL" | "WEEKEND" | "HOLIDAY" | "OUT_OF_TERM";

export interface SchoolCalendarFacts {
  /** The days the school's country is open, as `CountryProfile.schoolDays`
   *  numbers them (JS day numbers, 0 = Sunday) — read through `isSchoolDay`. */
  schoolDays: readonly number[];
  /** Terms WITH dates ("YYYY-MM-DD", inclusive). */
  terms: ReadonlyArray<{ start: string; end: string }>;
  /** Holidays ("YYYY-MM-DD", inclusive), with the name to show. */
  holidays: ReadonlyArray<{ start: string; end: string; name: string }>;
  /** True when the school has dated NO term at all — then term membership
   *  cannot be judged and fails OPEN (every open weekday counts), which the
   *  screen states, rather than painting the whole year "outside term". */
  noTermDates: boolean;
}

/** What kind of day `date` is at this school. Order matters: a holiday inside
 *  term is a holiday; a weekend is a weekend whatever else covers it. */
export function dayKind(date: string, f: SchoolCalendarFacts): { kind: DayKind; holiday?: string } {
  // ONE rule for "is the school open on this weekday" — the register reminder's.
  if (!isSchoolDay(date, f.schoolDays)) return { kind: "WEEKEND" };
  const h = f.holidays.find((x) => x.start <= date && date <= x.end);
  if (h) return { kind: "HOLIDAY", holiday: h.name };
  if (!f.noTermDates && !f.terms.some((t) => t.start <= date && date <= t.end)) return { kind: "OUT_OF_TERM" };
  return { kind: "SCHOOL" };
}

/**
 * What a cell shows. The COLOUR each maps to is the screen's business; the
 * MEANING is fixed here:
 *  PRESENT (green) · LATE (yellow) · ABSENT (red) · EXCUSED / ON_LEAVE (blue) ·
 *  NOT_RECORDED (grey — pupils: a school day nobody marked them) ·
 *  PENDING (today, not marked yet — not grey until the day is over) ·
 *  NO_SCHOOL (weekend, holiday, outside term) · NOT_ON_ROLL (before they
 *  joined / after they left, or not employed then) · FUTURE.
 */
export type AttendanceDayState =
  | "PRESENT"
  | "LATE"
  | "ABSENT"
  | "EXCUSED"
  | "ON_LEAVE"
  | "NOT_RECORDED"
  | "PENDING"
  | "NO_SCHOOL"
  | "NOT_ON_ROLL"
  | "FUTURE";

/** The letter printed in a cell, so the calendar reads without colour too. */
export const ATTENDANCE_DAY_LETTER: Record<AttendanceDayState, string> = {
  PRESENT: "P",
  LATE: "L",
  ABSENT: "A",
  EXCUSED: "E",
  ON_LEAVE: "V",
  NOT_RECORDED: "–",
  PENDING: "·",
  NO_SCHOOL: "",
  NOT_ON_ROLL: "",
  FUTURE: "",
};

export interface AttendanceMonthTotals {
  /** Open school days in the month that have passed (or today, once marked). */
  schoolDays: number;
  present: number;
  late: number;
  absent: number;
  excused: number;
  /** Staff only: approved leave. */
  onLeave: number;
  /** School days nobody recorded — beside the rate, never in it. */
  notRecorded: number;
  /** Attended (present + late) over RECORDED days; null when none recorded. */
  attendancePct: number | null;
  /** On time (present) over attended (present + late); null when none attended. */
  punctualityPct: number | null;
}

/** Totals over a set of cells — ONE arithmetic for every view. */
export function monthTotals(states: AttendanceDayState[]): AttendanceMonthTotals {
  const c = (s: AttendanceDayState) => states.filter((x) => x === s).length;
  const present = c("PRESENT");
  const late = c("LATE");
  const absent = c("ABSENT");
  const excused = c("EXCUSED");
  const onLeave = c("ON_LEAVE");
  const notRecorded = c("NOT_RECORDED");
  const recorded = present + late + absent;
  const attended = present + late;
  const pct = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);
  return {
    schoolDays: recorded + excused + onLeave + notRecorded,
    present,
    late,
    absent,
    excused,
    onLeave,
    notRecorded,
    attendancePct: pct(attended, recorded),
    punctualityPct: pct(present, attended),
  };
}

/** Minutes after midnight -> "HH:MM". */
export function minutesToHhmm(minutes: number): string {
  const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}
