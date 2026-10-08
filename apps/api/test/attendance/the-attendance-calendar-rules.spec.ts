/**
 * The attendance calendar's rules (`@sms/types/attendance-calendar`) — what
 * kind of day a date is, when an arrival is late, and how a month is totalled —
 * plus the cell rule for one pupil-day (`pupilDayState`).
 */
import {
  DEFAULT_LATE_GRACE_MINUTES,
  daysOfMonth,
  dayKind,
  effectiveGraceMinutes,
  hhmmMinutes,
  isLateArrival,
  minutesToHhmm,
  monthTotals,
  type SchoolCalendarFacts,
} from "@sms/types";
import { onRollOn, pupilDayState } from "../../src/attendance/attendance-calendar.service";

// Monday to Friday, in the platform's numbering (JS day numbers, 0 = Sunday).
const MON_FRI = [1, 2, 3, 4, 5];
// Sunday to Thursday (Egypt, Saudi Arabia).
const SUN_THU = [0, 1, 2, 3, 4];
const facts = (over: Partial<SchoolCalendarFacts> = {}): SchoolCalendarFacts => ({
  schoolDays: MON_FRI,
  terms: [{ start: "2026-09-07", end: "2026-12-11" }],
  holidays: [{ start: "2026-10-01", end: "2026-10-01", name: "Independence Day" }],
  noTermDates: false,
  ...over,
});

describe("what kind of day it is", () => {
  it("uses the country's OWN week — Sunday is a school day in Cairo and not in Lagos", () => {
    // 2026-10-04 is a Sunday; 2026-10-09 a Friday.
    expect(dayKind("2026-10-04", facts()).kind).toBe("WEEKEND");
    expect(dayKind("2026-10-04", facts({ schoolDays: SUN_THU })).kind).toBe("SCHOOL");
    expect(dayKind("2026-10-09", facts({ schoolDays: SUN_THU })).kind).toBe("WEEKEND");
  });

  it("a holiday inside term is a holiday, named", () => {
    expect(dayKind("2026-10-01", facts())).toEqual({ kind: "HOLIDAY", holiday: "Independence Day" });
  });

  it("an open weekday outside every dated term is outside term", () => {
    expect(dayKind("2026-08-03", facts()).kind).toBe("OUT_OF_TERM");
    expect(dayKind("2026-09-07", facts()).kind).toBe("SCHOOL"); // the first day counts
  });

  it("a school that has dated NO term fails OPEN — every open weekday counts, rather than a whole year 'outside term'", () => {
    expect(dayKind("2026-08-03", facts({ terms: [], noTermDates: true })).kind).toBe("SCHOOL");
  });

  it("knows a month's days, leap years included, and refuses a malformed month", () => {
    expect(daysOfMonth("2028-02")).toHaveLength(29);
    expect(daysOfMonth("2026-02")).toHaveLength(28);
    expect(daysOfMonth("2026-13")).toEqual([]);
  });
});

describe("when an arrival is late", () => {
  it("late only AFTER resumption + grace; exactly on the boundary is on time", () => {
    const at = (hhmm: string) => hhmmMinutes(hhmm)!;
    expect(isLateArrival(at("07:55"), "07:45", 10)).toBe(false);
    expect(isLateArrival(at("07:56"), "07:45", 10)).toBe(true);
    expect(isLateArrival(at("07:45"), "07:45", 0)).toBe(false);
    expect(isLateArrival(at("07:46"), "07:45", 0)).toBe(true);
  });

  it("no resumption time set (or a malformed one) is NEVER late — a rule the school has not stated is not enforced", () => {
    expect(isLateArrival(hhmmMinutes("11:00")!, null, 10)).toBe(false);
    expect(isLateArrival(hhmmMinutes("11:00")!, "25:00", 10)).toBe(false);
  });

  it("grace defaults to 10 minutes and refuses nonsense", () => {
    expect(effectiveGraceMinutes(null)).toBe(DEFAULT_LATE_GRACE_MINUTES);
    expect(DEFAULT_LATE_GRACE_MINUTES).toBe(10);
    expect(effectiveGraceMinutes(-5)).toBe(10);
    expect(effectiveGraceMinutes(500)).toBe(10);
    expect(effectiveGraceMinutes(0)).toBe(0);
  });

  it("formats a school-clock time", () => {
    expect(minutesToHhmm(7 * 60 + 5)).toBe("07:05");
  });
});

describe("a month's totals", () => {
  it("a day nobody recorded is counted BESIDE the rate, never in it", () => {
    const t = monthTotals(["PRESENT", "PRESENT", "LATE", "ABSENT", "NOT_RECORDED", "NOT_RECORDED", "NO_SCHOOL", "FUTURE"]);
    expect(t).toMatchObject({ schoolDays: 6, present: 2, late: 1, absent: 1, notRecorded: 2 });
    // 3 attended of 4 RECORDED — the two grey days are not absences.
    expect(t.attendancePct).toBe(75);
    // 2 on time of 3 attended.
    expect(t.punctualityPct).toBe(66.7);
  });

  it("nothing recorded is 'no figure', not 0%", () => {
    expect(monthTotals(["NOT_RECORDED", "NO_SCHOOL"]).attendancePct).toBeNull();
  });
});

describe("one pupil-day", () => {
  const f = facts();
  const today = "2026-10-15";
  it("a mark wins, whatever the day", () => {
    expect(pupilDayState("2026-10-03", today, f, true, "PRESENT")).toBe("PRESENT"); // a Saturday trip register
  });
  it("grey only for a PAST school day, on the roll, with no mark", () => {
    expect(pupilDayState("2026-10-14", today, f, true, null)).toBe("NOT_RECORDED");
  });
  it("today is not grey yet — it is pending", () => {
    expect(pupilDayState(today, today, f, true, null)).toBe("PENDING");
  });
  it("before the pupil joined is not counted against anyone", () => {
    expect(pupilDayState("2026-10-14", today, f, false, null)).toBe("NOT_ON_ROLL");
  });
  it("weekends, holidays and the future are not school days to record", () => {
    expect(pupilDayState("2026-10-03", today, f, true, null)).toBe("NO_SCHOOL");
    expect(pupilDayState("2026-10-01", today, f, true, null)).toBe("NO_SCHOOL");
    expect(pupilDayState("2026-10-20", today, f, true, null)).toBe("FUTURE");
  });
  it("on the roll: from the enrolment day, up to (not including) the day it ended — as onRollOnDaySql", () => {
    const e = { classId: "c", enrolledAt: new Date("2026-10-05T09:00:00Z"), endedAt: new Date("2026-10-12T00:00:00Z") };
    expect(onRollOn(e, "2026-10-04")).toBe(false);
    expect(onRollOn(e, "2026-10-05")).toBe(true);
    expect(onRollOn(e, "2026-10-11")).toBe(true);
    expect(onRollOn(e, "2026-10-12")).toBe(false);
  });
});
