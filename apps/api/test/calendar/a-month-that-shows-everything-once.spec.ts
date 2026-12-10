// =============================================================================
// The calendar month: every kind of dated thing, through its OWN module's scope
// =============================================================================
// Pinned here:
//   * each source is asked for ONE month (never "everything upcoming", never the
//     school's whole history) — the cost of a month cannot grow with age;
//   * WHO sees WHAT is the owning module's decision: a family is read through
//     `myExams` (their seats), never the exam board's full list;
//   * days are the SCHOOL's: a Lagos 00:30 is that day, not the UTC day before;
//   * vacations are the gaps between terms, never invented after the last one;
//   * a source holding more than it returned, or failing, is SAID — a month
//     that is quietly short looks exactly like a quiet month.
// =============================================================================

import { BadRequestException } from "@nestjs/common";
import {
  CalendarMonthService,
  monthDays,
  parseMonth,
  vacationsBetween,
} from "../../src/calendar/calendar-month.service";
import type { Principal } from "../../src/integrity/integrity.foundation";

describe("the month window", () => {
  it("accepts a real month and refuses one that would roll", () => {
    expect(parseMonth("2027-02", "2027-01")).toBe("2027-02");
    expect(parseMonth(undefined, "2027-01")).toBe("2027-01");
    expect(() => parseMonth("2027-13", "x")).toThrow(BadRequestException);
    expect(() => parseMonth("27-1", "x")).toThrow(/YYYY-MM/);
  });

  it("knows how long a month is, leap years included", () => {
    expect(monthDays("2028-02")).toEqual({ first: "2028-02-01", last: "2028-02-29", next: "2028-03-01" });
    expect(monthDays("2027-12")).toEqual({ first: "2027-12-01", last: "2027-12-31", next: "2028-01-01" });
  });
});

describe("vacations", () => {
  const terms = [
    { name: "First Term", startDate: "2026-09-14", endDate: "2026-12-18" },
    { name: "Second Term", startDate: "2027-01-11", endDate: "2027-04-02" },
  ];

  it("are the days BETWEEN terms, clipped to the month", () => {
    expect(vacationsBetween(terms, "2026-12-01", "2026-12-31")).toEqual([
      { from: "2026-12-19", to: "2026-12-31", after: "First Term", before: "Second Term" },
    ]);
    expect(vacationsBetween(terms, "2027-01-01", "2027-01-31")).toEqual([
      { from: "2027-01-01", to: "2027-01-10", after: "First Term", before: "Second Term" },
    ]);
  });

  it("are never invented after the last term the school has recorded", () => {
    expect(vacationsBetween(terms, "2027-04-01", "2027-04-30")).toEqual([]);
  });

  it("are not drawn between back-to-back terms", () => {
    const tight = [
      { name: "A", startDate: "2027-01-01", endDate: "2027-01-31" },
      { name: "B", startDate: "2027-02-01", endDate: "2027-02-28" },
    ];
    expect(vacationsBetween(tight, "2027-01-01", "2027-02-28")).toEqual([]);
  });
});

// --- the composition ---------------------------------------------------------

const P = (roles: string[], permissions: string[]): Principal =>
  ({ schoolId: "s1", userId: "u1", roles, permissions }) as unknown as Principal;

function harness(over: { cbtOn?: boolean; examFails?: boolean } = {}) {
  const calls: Record<string, unknown[]> = {};
  const note = (k: string, ...a: unknown[]) => { calls[k] = a; };
  const tx = {
    schoolHoliday: { findMany: jest.fn(async () => [
      { id: "h1", name: "Christmas", startDate: new Date("2026-12-25T00:00:00Z"), endDate: new Date("2026-12-26T00:00:00Z") },
    ]) },
    term: { findMany: jest.fn(async () => [
      { id: "t1", name: "First Term", startDate: new Date("2026-09-14T00:00:00Z"), endDate: new Date("2026-12-18T00:00:00Z"), session: { name: "2026/27" } },
      { id: "t2", name: "Second Term", startDate: new Date("2027-01-11T00:00:00Z"), endDate: new Date("2027-04-02T00:00:00Z"), session: { name: "2026/27" } },
    ]) },
  };
  const svc = new CalendarMonthService(
    { runAsTenantReadOnly: (_c: unknown, fn: (t: unknown) => unknown) => fn(tx) } as never,
    { forSchool: async () => ({ timezone: "Africa/Lagos" }) } as never,
    { isEnabled: async () => over.cbtOn ?? true } as never,
    {
      listEvents: async (_p: unknown, o: unknown) => {
        note("events", o);
        return {
          truncated: false,
          items: [{
            // 23:30 UTC on 30 Nov is 00:30 on 1 Dec in Lagos.
            id: "e1", title: "Carol service", category: "GENERAL", allDay: false, audience: "ALL", canEdit: true,
            occurrenceStartsAt: new Date("2026-11-30T23:30:00Z"), occurrenceEndsAt: null,
          }],
        };
      },
    } as never,
    {
      listSittings: async (_p: unknown, o: unknown) => {
        note("listSittings", o);
        return { items: [{ id: "x1", title: "Maths", subject: null, date: "2026-12-07", startsAt: "09:00", hall: "Hall A", className: "JSS1" }], total: 3 };
      },
      myExams: async (_p: unknown, w: unknown) => {
        note("myExams", w);
        if (over.examFails) throw new Error("boom");
        return [{ studentId: "k1", studentName: "Ada", title: "English", subject: null, date: "2026-12-08", startsAt: "10:00", endsAt: "12:00", hall: "Hall B", seatNo: 4 }];
      },
      myInvigilations: async () => [],
    } as never,
    {
      mySlots: async () => ({ items: [], total: 0, shown: 0 }),
      myBookings: async (_p: unknown, _w: unknown, r: unknown) => {
        note("myBookings", r);
        return { items: [], total: 0, shown: 0 };
      },
    } as never,
    {
      listExams: async (_p: unknown, staff: boolean, _s: unknown, o: unknown) => {
        note("cbt", staff, o);
        return { items: [], total: 0, shown: 0 };
      },
    } as never,
  );
  return { svc, calls };
}

const parent = P(["parent"], ["event.read", "class.read", "timetable.read", "meeting.book", "cbt.take"]);
const principal = P(["principal"], ["event.read", "event.write", "class.read", "exam.manage", "meeting.host"]);

describe("a month of the calendar", () => {
  it("asks every source for that month only, in the school's own midnights", async () => {
    const { svc, calls } = harness();
    await svc.month(parent, "2026-12");
    // Lagos is UTC+1: the month opens at 23:00 UTC the day before.
    const range = { from: new Date("2026-11-30T23:00:00Z"), to: new Date("2026-12-31T23:00:00Z") };
    expect(calls.events).toEqual([{ range }]);
    expect(calls.myBookings).toEqual([range]);
    expect(calls.myExams).toEqual([{ from: new Date("2026-12-01T00:00:00Z"), to: new Date("2026-12-31T00:00:00Z") }]);
    expect(calls.cbt).toEqual([false, { from: range.from, to: range.to }]);
  });

  it("reads a family through their OWN seats, and the exam board through its list", async () => {
    const fam = harness();
    await fam.svc.month(parent, "2026-12");
    expect(fam.calls.myExams).toBeDefined();
    expect(fam.calls.listSittings).toBeUndefined();
    const lead = harness();
    await lead.svc.month(principal, "2026-12");
    expect(lead.calls.listSittings).toEqual([{ from: "2026-12-01", to: "2026-12-31" }]);
    expect(lead.calls.myExams).toBeUndefined();
  });

  it("puts an instant on the SCHOOL's day, and names whose exam it is for a parent", async () => {
    const { svc } = harness();
    const m = await svc.month(parent, "2026-12");
    expect(m.items.find((i) => i.title === "Carol service")).toMatchObject({ date: "2026-12-01", time: "00:30", kind: "EVENT" });
    expect(m.items.find((i) => i.kind === "EXAM")).toMatchObject({ date: "2026-12-08", detail: "Ada · Hall B · seat 4" });
  });

  it("draws holidays, term dates and the vacation between terms", async () => {
    const { svc } = harness();
    const m = await svc.month(parent, "2026-12");
    const kinds = m.items.map((i) => `${i.kind}:${i.date}:${i.endDate}`);
    expect(kinds).toEqual(expect.arrayContaining([
      "HOLIDAY:2026-12-25:2026-12-26",
      "TERM:2026-12-18:2026-12-18",
      "VACATION:2026-12-19:2026-12-31",
    ]));
  });

  it("SAYS when a source held more than it returned", async () => {
    const { svc } = harness();
    const m = await svc.month(principal, "2026-12");
    expect(m.gaps).toEqual([{ kind: "EXAM", shown: 1, total: 3, href: "/exams" }]);
  });

  it("names a source that failed rather than drawing a quiet month", async () => {
    const { svc } = harness({ examFails: true });
    const m = await svc.month(parent, "2026-12");
    expect(m.unavailable).toEqual(["EXAM"]);
    expect(m.items.some((i) => i.kind === "HOLIDAY")).toBe(true); // the rest still drawn
  });

  it("shows no tests where the school's plan has no CBT", async () => {
    const { svc, calls } = harness({ cbtOn: false });
    await svc.month(parent, "2026-12");
    expect(calls.cbt).toBeUndefined();
  });

  it("offers Edit only on events the reader may change AND write", async () => {
    const { svc } = harness();
    expect((await svc.month(principal, "2026-12")).items.find((i) => i.kind === "EVENT")?.editable?.id).toBe("e1");
    expect((await svc.month(parent, "2026-12")).items.find((i) => i.kind === "EVENT")?.editable).toBeNull();
  });
});
