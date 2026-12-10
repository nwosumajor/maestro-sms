// =============================================================================
// The calendar MONTH: every kind of dated thing a reader may see, merged
// =============================================================================
// Each kind is read through the module that OWNS it, with a month window — the
// exam board's scope decides who sees which sitting, the meetings module's
// decides which slots and bookings, CBT's decides which tests. Nothing here
// re-states a who-sees-what rule: a second copy is how two screens come to
// disagree about the same exam.
//
// COST: every read is bounded by the MONTH (and each source's own page cap),
// never by how long the school has existed — a school ten years in pays what
// a school ten days in pays. Where a source holds more in the month than its
// page carries, the response says so in `gaps` rather than drawing a calendar
// that is quietly short.
//
// DAYS ARE THE SCHOOL'S. Instants are converted with the school's timezone on
// the server, and `@db.Date` columns are already days — never shifted.
// =============================================================================

import { BadRequestException, Inject, Injectable, Logger } from "@nestjs/common";
import {
  CBT_PERMISSIONS,
  COMMUNICATION_PERMISSIONS,
  EXAM_PERMISSIONS,
  LMS_PERMISSIONS,
  MEETING_PERMISSIONS,
  TIMETABLE_PERMISSIONS,
  MODULES,
  isStaffRoles,
  kindOfEventCategory,
  schoolDateString,
  schoolMidnight,
  schoolTimeString,
  type CalendarKind,
  type Permission,
  type CalendarMonthDto,
  type CalendarMonthGapDto,
  type CalendarMonthItemDto,
} from "@sms/types";
import {
  TENANT_DATABASE,
  type Principal,
  type TenantDatabase,
} from "../integrity/integrity.foundation";
import { SchoolRegionService } from "../foundation/school-region.service";
import { ModuleEntitlementService } from "../foundation/module-entitlement.service";
import { EventsService } from "../communication/events.service";
import { ExamService } from "../exam/exam.service";
import { MeetingService } from "../meeting/meeting.service";
import { CbtService } from "../cbt/cbt.service";

/** Terms either side of the month, to find the vacations that cross into it. */
const TERM_LOOKAROUND_DAYS = 400;
const TERM_CAP = 40;
const HOLIDAY_CAP = 200;

const has = (p: Principal, perm: Permission) => p.permissions.includes(perm);
const dayOfDbDate = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (day: string, n: number) => {
  const t = new Date(`${day}T00:00:00.000Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};

/** `YYYY-MM`, validated by round trip (a 13th month is refused, not rolled). */
export function parseMonth(raw: string | undefined, fallback: string): string {
  const m = (raw ?? "").trim() || fallback;
  if (!/^\d{4}-\d{2}$/.test(m)) throw new BadRequestException("month must be YYYY-MM");
  const d = new Date(`${m}-01T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 7) !== m) {
    throw new BadRequestException("month must be a real month, YYYY-MM");
  }
  return m;
}

/** First day, last day and the first day of the next month, as `YYYY-MM-DD`. */
export function monthDays(month: string): { first: string; last: string; next: string } {
  const first = `${month}-01`;
  const n = new Date(`${first}T00:00:00.000Z`);
  n.setUTCMonth(n.getUTCMonth() + 1);
  const next = n.toISOString().slice(0, 10);
  return { first, last: addDays(next, -1), next };
}

/**
 * Vacations: the gaps BETWEEN consecutive terms, clipped to the month.
 * Derived, never typed — a school sets its term dates and the holidays between
 * follow. No gap is invented after the last term the school has recorded.
 */
export function vacationsBetween(
  terms: Array<{ name: string; startDate: string; endDate: string }>,
  first: string,
  last: string,
): Array<{ from: string; to: string; after: string; before: string }> {
  const sorted = [...terms].sort((a, b) => a.startDate.localeCompare(b.startDate));
  const out: Array<{ from: string; to: string; after: string; before: string }> = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    const from = addDays(sorted[i].endDate, 1);
    const to = addDays(sorted[i + 1].startDate, -1);
    if (from > to) continue; // back-to-back or overlapping terms: no break
    if (to < first || from > last) continue; // not in this month
    out.push({ from: from < first ? first : from, to: to > last ? last : to, after: sorted[i].name, before: sorted[i + 1].name });
  }
  return out;
}

@Injectable()
export class CalendarMonthService {
  private readonly logger = new Logger("CalendarMonth");

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    private readonly region: SchoolRegionService,
    private readonly entitlements: ModuleEntitlementService,
    private readonly events: EventsService,
    private readonly exams: ExamService,
    private readonly meetings: MeetingService,
    private readonly cbt: CbtService,
  ) {}

  async month(p: Principal, rawMonth?: string): Promise<CalendarMonthDto> {
    const tz = (await this.region.forSchool(p.schoolId)).timezone;
    const today = schoolDateString(tz);
    const month = parseMonth(rawMonth, today.slice(0, 7));
    const { first, last, next } = monthDays(month);
    // Instants for timestamp columns (the school's midnights), days for @db.Date ones.
    const range = { from: schoolMidnight(first, tz), to: schoolMidnight(next, tz) };
    const dayRange = { from: new Date(`${first}T00:00:00.000Z`), to: new Date(`${last}T00:00:00.000Z`) };
    const day = (at: Date) => schoolDateString(tz, at);
    const time = (at: Date) => schoolTimeString(tz, at).slice(11);

    const items: CalendarMonthItemDto[] = [];
    const gaps: CalendarMonthGapDto[] = [];
    const unavailable: CalendarKind[] = [];
    const gap = (kind: CalendarKind, shown: number, total: number, href: string | null) => {
      if (total > shown) gaps.push({ kind, shown, total, href });
    };
    // One source failing must not blank the month; it is NAMED, never dropped.
    const source = async (kinds: CalendarKind[], fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (err) {
        this.logger.warn(`calendar month: ${kinds.join("/")} unavailable for ${p.schoolId}: ${(err as Error).message}`);
        for (const k of kinds) if (!unavailable.includes(k)) unavailable.push(k);
      }
    };

    // --- calendar events (their own type decides the colour) -----------------
    await source(["EVENT"], async () => {
      const w = await this.events.listEvents(p, { range });
      for (const e of w.items) {
        const start = e.occurrenceStartsAt;
        const end = e.occurrenceEndsAt ?? start;
        items.push({
          key: `ev:${e.id}:${start.getTime()}`,
          kind: kindOfEventCategory(e.category),
          title: e.title,
          date: day(start),
          // An all-day event ends at 23:59:59 of its last day; a timed one on its own day.
          endDate: day(end) < day(start) ? day(start) : day(end),
          time: e.allDay ? null : time(start),
          detail: e.audience === "STAFF" ? "Staff only" : null,
          href: null,
          editable:
            e.canEdit && has(p, COMMUNICATION_PERMISSIONS.EVENT_WRITE)
              ? {
                  id: e.id, title: e.title, startsAt: e.startsAt, endsAt: e.endsAt, allDay: e.allDay,
                  audience: e.audience, category: e.category, recurrence: e.recurrence,
                  recurrenceUntil: e.recurrenceUntil, recurrenceDays: e.recurrenceDays, provider: e.provider,
                }
              : null,
        });
      }
      if (w.truncated) gaps.push({ kind: "EVENT", shown: w.items.length, total: w.items.length + 1, href: null });
    });

    // --- holidays, term dates and the vacations between terms ----------------
    if (has(p, LMS_PERMISSIONS.CLASS_READ)) {
      await source(["HOLIDAY", "VACATION", "TERM"], () =>
        this.db.runAsTenantReadOnly({ schoolId: p.schoolId, userId: p.userId }, async (tx) => {
          const holidays = await tx.schoolHoliday.findMany({
            where: { startDate: { lte: dayRange.to }, endDate: { gte: dayRange.from } },
            orderBy: [{ startDate: "asc" }, { id: "asc" }],
            take: HOLIDAY_CAP,
            select: { id: true, name: true, startDate: true, endDate: true },
          });
          for (const h of holidays) {
            items.push({
              key: `hol:${h.id}`, kind: "HOLIDAY", title: h.name,
              date: dayOfDbDate(h.startDate), endDate: dayOfDbDate(h.endDate),
              time: null, detail: null, href: null, editable: null,
            });
          }
          const around = TERM_LOOKAROUND_DAYS * 86_400_000;
          const terms = await tx.term.findMany({
            where: {
              startDate: { not: null, lte: new Date(dayRange.to.getTime() + around) },
              endDate: { not: null, gte: new Date(dayRange.from.getTime() - around) },
            },
            orderBy: [{ startDate: "asc" }, { id: "asc" }],
            take: TERM_CAP,
            select: { id: true, name: true, startDate: true, endDate: true, session: { select: { name: true } } },
          });
          const dated = terms.map((t) => ({
            id: t.id,
            name: `${t.name} (${t.session.name})`,
            startDate: dayOfDbDate(t.startDate as Date),
            endDate: dayOfDbDate(t.endDate as Date),
          }));
          for (const t of dated) {
            if (t.startDate >= first && t.startDate <= last) {
              items.push({ key: `ts:${t.id}`, kind: "TERM", title: `${t.name} begins`, date: t.startDate, endDate: t.startDate, time: null, detail: null, href: null, editable: null });
            }
            if (t.endDate >= first && t.endDate <= last) {
              items.push({ key: `te:${t.id}`, kind: "TERM", title: `${t.name} ends`, date: t.endDate, endDate: t.endDate, time: null, detail: null, href: null, editable: null });
            }
          }
          for (const v of vacationsBetween(dated, first, last)) {
            items.push({
              key: `vac:${v.from}`, kind: "VACATION", title: "Vacation",
              date: v.from, endDate: v.to, time: null, detail: `Between ${v.after} and ${v.before}`,
              href: null, editable: null,
            });
          }
        }),
      );
    }

    // --- exams: through the exam board's own scope ---------------------------
    if (has(p, EXAM_PERMISSIONS.EXAM_MANAGE)) {
      await source(["EXAM"], async () => {
        const page = await this.exams.listSittings(p, { from: first, to: last });
        for (const s of page.items) {
          items.push({
            key: `sit:${s.id}`, kind: "EXAM", title: s.subject ? `${s.title} — ${s.subject}` : s.title,
            date: s.date, endDate: s.date, time: s.startsAt,
            detail: [s.hall, s.className].filter(Boolean).join(" · ") || null, href: "/exams", editable: null,
          });
        }
        gap("EXAM", page.items.length, page.total, "/exams");
      });
    } else if (has(p, TIMETABLE_PERMISSIONS.TIMETABLE_READ)) {
      await source(["EXAM"], async () => {
        const seats = await this.exams.myExams(p, dayRange);
        for (const s of seats) {
          items.push({
            key: `seat:${s.studentId}:${s.date}:${s.startsAt}:${s.title}`, kind: "EXAM", title: s.subject ? `${s.title} — ${s.subject}` : s.title,
            date: s.date, endDate: s.date, time: s.startsAt,
            // A parent of several children needs to know WHOSE paper it is.
            detail: [p.roles.includes("parent") ? s.studentName : null, s.hall, s.seatNo ? `seat ${s.seatNo}` : null].filter(Boolean).join(" · ") || null,
            href: "/exams", editable: null,
          });
        }
        if (isStaffRoles(p.roles)) {
          for (const s of await this.exams.myInvigilations(p, dayRange)) {
            items.push({
              key: `inv:${s.date}:${s.startsAt}:${s.title}`, kind: "EXAM", title: s.subject ? `${s.title} — ${s.subject}` : s.title,
              date: s.date, endDate: s.date, time: s.startsAt,
              detail: [s.studentName, s.hall].filter(Boolean).join(" · "), href: "/exams", editable: null,
            });
          }
        }
      });
    }

    // --- meetings: the slots a host runs, the bookings a family holds --------
    if (has(p, MEETING_PERMISSIONS.MEETING_HOST)) {
      await source(["MEETING"], async () => {
        const page = await this.meetings.mySlots(p, "upcoming", range);
        for (const m of page.items) {
          if (!m.active) continue;
          items.push({
            key: `slot:${m.id}`, kind: "MEETING", title: m.audienceLabel ? `Meeting — ${m.audienceLabel}` : "Meeting",
            date: day(m.startsAt), endDate: day(m.startsAt), time: time(m.startsAt),
            detail: [m.teacherName, m.location].filter(Boolean).join(" · ") || null, href: "/meetings", editable: null,
          });
        }
        gap("MEETING", page.shown, page.total, "/meetings");
      });
    }
    if (has(p, MEETING_PERMISSIONS.MEETING_BOOK)) {
      await source(["MEETING"], async () => {
        const page = await this.meetings.myBookings(p, "upcoming", range);
        for (const b of page.items) {
          items.push({
            key: `book:${b.id}`, kind: "MEETING", title: b.teacherName ? `Meeting with ${b.teacherName}` : "Meeting",
            date: day(b.startsAt), endDate: day(b.startsAt), time: time(b.startsAt),
            detail: [b.studentName, b.location].filter(Boolean).join(" · ") || null, href: "/meetings", editable: null,
          });
        }
        gap("MEETING", page.shown, page.total, "/meetings");
      });
    }

    // --- tests (CBT), only where the school's plan includes CBT --------------
    const canTest = has(p, CBT_PERMISSIONS.CBT_MANAGE) || has(p, CBT_PERMISSIONS.CBT_TAKE);
    if (canTest && (await this.entitlements.isEnabled(p.schoolId, MODULES.CBT))) {
      await source(["TEST"], async () => {
        const staff = has(p, CBT_PERMISSIONS.CBT_MANAGE);
        const page = await this.cbt.listExams(p, staff, undefined, { from: range.from, to: range.to });
        for (const t of page.items) {
          items.push({
            key: `cbt:${t.id}`, kind: "TEST", title: t.title,
            date: day(t.startAt), endDate: day(t.endAt) < day(t.startAt) ? day(t.startAt) : day(t.endAt), time: time(t.startAt),
            detail: staff && t.status !== "PUBLISHED" ? `${t.status.toLowerCase().replace("_", " ")}` : `${t.durationMinutes} min`,
            href: "/cbt", editable: null,
          });
        }
        gap("TEST", page.shown, page.total, "/cbt");
      });
    }

    items.sort((a, b) => a.date.localeCompare(b.date) || (a.time ?? "").localeCompare(b.time ?? "") || a.title.localeCompare(b.title));
    return { month, today, items, gaps, unavailable };
  }
}
