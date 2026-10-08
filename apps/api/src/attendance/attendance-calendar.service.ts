// =============================================================================
// The attendance calendar — a month, one cell per day
// =============================================================================
// Three views of the same register, built from the same rules
// (`@sms/types/attendance-calendar` for what a cell means, `school-calendar.ts`
// for what kind of day a date is):
//   - ONE PUPIL's month (the pupil, their guardians, their teachers, leadership);
//   - ONE CLASS's month: pupils down the side, days across — the paper register
//     sheet, with each day's totals;
//   - THE WHOLE SCHOOL's month: classes down the side, a register per day —
//     where a register nobody took shows up as MISSED rather than vanishing
//     into an average.
// Scope is INHERITED from the register screens (AttendanceService), never
// restated. Every read is bounded to one month on `date`, the partition key of
// attendance_record, so it touches one or two partitions however old the
// school is.
// =============================================================================
import { ForbiddenException, Inject, Injectable } from "@nestjs/common";
import {
  dayKind,
  effectiveGraceMinutes,
  monthTotals,
  schoolDateString,
  type AttendanceCalendarDayDto,
  type AttendanceCalendarDto,
  type AttendanceDayState,
  type ClassAttendanceMonthDto,
  type SchoolAttendanceMonthDto,
  type SchoolCalendarFacts,
} from "@sms/types";
import { TENANT_DATABASE, type Principal, type TenantDatabase, type TenantTx } from "../integrity/integrity.foundation";
import { SchoolRegionService } from "../foundation/school-region.service";
import { AttendanceService } from "./attendance.service";
import { calendarFacts, columnKind, monthParam, noSchoolReason } from "./school-calendar";

const iso = (d: Date) => d.toISOString().slice(0, 10);

type Enrolment = { classId: string; enrolledAt: Date; endedAt: Date | null };
type Mark = { status: string; arrivedAt: Date | null; note: string | null; markedBy: string | null; updatedAt: Date };

/** On the roll on `date` — the rule `onRollOnDaySql` states in SQL. */
export function onRollOn(e: Enrolment, date: string): boolean {
  return iso(e.enrolledAt) <= date && (e.endedAt === null || date < iso(e.endedAt));
}

/**
 * ONE pupil-day. A mark, when there is one, is shown whatever the day — a
 * register taken on a Saturday trip is still a register. Otherwise: no school,
 * not on the roll, the future, today (not marked YET), or a school day nobody
 * recorded.
 */
export function pupilDayState(date: string, today: string, facts: SchoolCalendarFacts, onRoll: boolean, mark: string | null): AttendanceDayState {
  if (mark) return mark as AttendanceDayState;
  if (dayKind(date, facts).kind !== "SCHOOL") return "NO_SCHOOL";
  if (date > today) return "FUTURE";
  if (!onRoll) return "NOT_ON_ROLL";
  if (date === today) return "PENDING";
  return "NOT_RECORDED";
}

@Injectable()
export class AttendanceCalendarService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    private readonly attendance: AttendanceService,
    private readonly region: SchoolRegionService,
  ) {}

  /** One pupil's month. */
  async pupilMonth(p: Principal, studentId: string, month?: string): Promise<AttendanceCalendarDto> {
    return this.db.runAsTenant({ schoolId: p.schoolId, userId: p.userId }, async (tx) => {
      await this.attendance.assertStudentInScope(tx, p, studentId);
      const { today, facts, m, school } = await this.frame(tx, p.schoolId, month);
      const [pupil, enrolments, marks] = await Promise.all([
        tx.user.findFirst({ where: { id: studentId }, select: { id: true, name: true } }),
        tx.enrollment.findMany({ where: { studentId }, select: { classId: true, enrolledAt: true, endedAt: true } }),
        this.pupilMarks(tx, [studentId], facts.days),
      ]);
      const mine = marks.get(studentId) ?? new Map<string, Mark>();
      const days: AttendanceCalendarDayDto[] = facts.days.map((date) => {
        const mark = mine.get(date) ?? null;
        const k = dayKind(date, facts);
        return {
          date,
          state: pupilDayState(date, today, facts, enrolments.some((e) => onRollOn(e, date)), mark?.status ?? null),
          noSchoolReason: noSchoolReason(k.kind, k.holiday),
          arrivedAt: mark?.arrivedAt ?? null,
          leftAt: null,
          markedBy: mark?.markedBy ?? null,
          note: mark?.note ?? null,
        };
      });
      return {
        month: m,
        subject: { id: studentId, name: pupil?.name ?? "", kind: "PUPIL" },
        days,
        totals: monthTotals(days.map((d) => d.state)),
        today,
        noTermDates: facts.noTermDates,
        resumption: { time: school.pupilResumptionTime, graceMinutes: school.graceMinutes },
      };
    });
  }

  /** One class's month — the register sheet. */
  async classMonth(p: Principal, classId: string, month?: string): Promise<ClassAttendanceMonthDto> {
    return this.db.runAsTenant({ schoolId: p.schoolId, userId: p.userId }, async (tx) => {
      await this.attendance.assertClassInScope(tx, p, classId);
      const { today, facts, m } = await this.frame(tx, p.schoolId, month);
      const first = new Date(`${facts.days[0]}T00:00:00.000Z`);
      const last = new Date(`${facts.days[facts.days.length - 1]}T00:00:00.000Z`);
      const [cls, enrolments, sessions] = await Promise.all([
        tx.class.findFirst({ where: { id: classId }, select: { name: true } }),
        // Anyone on THIS class's roll at any point in the month.
        tx.enrollment.findMany({
          where: { classId, enrolledAt: { lt: new Date(last.getTime() + 86_400_000) }, OR: [{ endedAt: null }, { endedAt: { gt: first } }] },
          select: { classId: true, enrolledAt: true, endedAt: true, student: { select: { id: true, name: true } } },
        }),
        tx.attendanceSession.findMany({
          where: { classId, date: { gte: first, lte: last } },
          select: { id: true, date: true, takenBy: { select: { name: true } } },
        }),
      ]);
      const sessionDate = new Map(sessions.map((s) => [s.id, iso(s.date)]));
      const records = sessions.length
        ? await tx.attendanceRecord.findMany({
            where: { sessionId: { in: sessions.map((s) => s.id) }, date: { gte: first, lte: last } },
            select: { sessionId: true, studentId: true, status: true },
          })
        : [];
      const markOf = new Map(records.map((r) => [`${r.studentId}|${sessionDate.get(r.sessionId)}`, r.status as string]));
      const withMarks = new Set(records.map((r) => r.sessionId));
      const takenOn = new Map<string, string | null>();
      for (const s of sessions) if (withMarks.has(s.id)) takenOn.set(iso(s.date), s.takenBy?.name ?? null);

      // One row per pupil, however many enrolment rows they have had here.
      const byPupil = new Map<string, { name: string; spans: Enrolment[] }>();
      for (const e of enrolments) {
        const row = byPupil.get(e.student.id) ?? { name: e.student.name, spans: [] };
        row.spans.push(e);
        byPupil.set(e.student.id, row);
      }
      const rows = [...byPupil.entries()]
        .sort((a, b) => a[1].name.localeCompare(b[1].name) || a[0].localeCompare(b[0]))
        .map(([studentId, r]) => {
          const states = facts.days.map((date) =>
            pupilDayState(date, today, facts, r.spans.some((e) => onRollOn(e, date)), markOf.get(`${studentId}|${date}`) ?? null),
          );
          return { studentId, name: r.name, states, totals: monthTotals(states) };
        });
      const columns = facts.days.map((date, i) => {
        const col = columnKind(date, today, facts);
        const count = (s: AttendanceDayState) => rows.filter((r) => r.states[i] === s).length;
        return {
          date,
          kind: col.kind,
          noSchoolReason: col.noSchoolReason,
          taken: takenOn.has(date),
          takenBy: takenOn.get(date) ?? null,
          present: count("PRESENT"),
          late: count("LATE"),
          absent: count("ABSENT"),
          excused: count("EXCUSED"),
          notRecorded: count("NOT_RECORDED"),
        };
      });
      return { month: m, classId, className: cls?.name ?? "", columns, rows, today, noTermDates: facts.noTermDates };
    });
  }

  /** Every class's registers for the month — leadership only. */
  async schoolMonth(p: Principal, month?: string): Promise<SchoolAttendanceMonthDto> {
    if (!this.attendance.seesWholeSchool(p)) {
      throw new ForbiddenException("The whole-school register board is for school leadership. Your own classes are on Attendance.");
    }
    return this.db.runAsTenant({ schoolId: p.schoolId, userId: p.userId }, async (tx) => {
      const { today, facts, m } = await this.frame(tx, p.schoolId, month);
      const first = new Date(`${facts.days[0]}T00:00:00.000Z`);
      const last = new Date(`${facts.days[facts.days.length - 1]}T00:00:00.000Z`);
      const [classes, enrolments, sessions, marked] = await Promise.all([
        tx.class.findMany({ select: { id: true, name: true, supervisor: { select: { name: true } } }, orderBy: [{ name: "asc" }, { id: "asc" }] }),
        tx.enrollment.findMany({
          where: { enrolledAt: { lt: new Date(last.getTime() + 86_400_000) }, OR: [{ endedAt: null }, { endedAt: { gt: first } }] },
          select: { classId: true, enrolledAt: true, endedAt: true },
        }),
        tx.attendanceSession.findMany({ where: { date: { gte: first, lte: last } }, select: { id: true, classId: true, date: true } }),
        // A register counts as TAKEN when it holds at least one mark — counted
        // in SQL, per session, inside the month's partitions.
        tx.attendanceRecord.groupBy({ by: ["sessionId"], where: { date: { gte: first, lte: last } }, _count: { _all: true } }),
      ]);
      const hasMarks = new Set(marked.map((g) => g.sessionId));
      const taken = new Set(sessions.filter((s) => hasMarks.has(s.id)).map((s) => `${s.classId}|${iso(s.date)}`));
      const spansOf = new Map<string, Enrolment[]>();
      for (const e of enrolments) {
        const list = spansOf.get(e.classId);
        if (list) list.push(e);
        else spansOf.set(e.classId, [e]);
      }
      const days = facts.days.map((date) => ({ date, ...columnKind(date, today, facts) }));
      let missedAll = 0;
      const rows = classes.map((c) => {
        const spans = spansOf.get(c.id) ?? [];
        const registers = days.map((d) => {
          if (taken.has(`${c.id}|${d.date}`)) return "TAKEN" as const;
          if (d.kind !== "SCHOOL" && d.kind !== "TODAY") return "NONE" as const;
          if (!spans.some((e) => onRollOn(e, d.date))) return "NONE" as const;
          return d.kind === "TODAY" ? ("PENDING" as const) : ("MISSED" as const);
        });
        const missed = registers.filter((r) => r === "MISSED").length;
        missedAll += missed;
        return { classId: c.id, className: c.name, teacher: c.supervisor?.name ?? null, registers, missed, taken: registers.filter((r) => r === "TAKEN").length };
      });
      return { month: m, days, rows, missed: missedAll, today, noTermDates: facts.noTermDates };
    });
  }

  /** The month, the school's today and its calendar facts — one frame for every view. */
  private async frame(tx: TenantTx, schoolId: string, month?: string) {
    const region = await this.region.inTx(tx, schoolId);
    const today = schoolDateString(region.timezone);
    const m = monthParam(month, today);
    const [facts, school] = await Promise.all([
      calendarFacts(tx, region.schoolDays, m),
      tx.school.findFirst({ where: { id: schoolId }, select: { pupilResumptionTime: true, lateGraceMinutes: true } }),
    ]);
    return {
      today,
      facts,
      m,
      school: { pupilResumptionTime: school?.pupilResumptionTime ?? null, graceMinutes: effectiveGraceMinutes(school?.lateGraceMinutes) },
    };
  }

  /** Each pupil's mark per day in the month, with who took the register. Where a
   *  pupil holds two marks on one day (moved class that morning) the LATER one
   *  is shown — the most recent statement about where they were. */
  private async pupilMarks(tx: TenantTx, studentIds: string[], days: string[]): Promise<Map<string, Map<string, Mark>>> {
    const first = new Date(`${days[0]}T00:00:00.000Z`);
    const last = new Date(`${days[days.length - 1]}T00:00:00.000Z`);
    const rows = await tx.attendanceRecord.findMany({
      where: { studentId: { in: studentIds }, date: { gte: first, lte: last } },
      select: { studentId: true, date: true, status: true, arrivedAt: true, note: true, updatedAt: true, session: { select: { takenBy: { select: { name: true } } } } },
    });
    const out = new Map<string, Map<string, Mark>>();
    for (const r of rows) {
      const per = out.get(r.studentId) ?? new Map<string, Mark>();
      const d = iso(r.date);
      const prev = per.get(d);
      if (!prev || r.updatedAt > prev.updatedAt) {
        per.set(d, { status: r.status, arrivedAt: r.arrivedAt, note: r.note, markedBy: r.session?.takenBy?.name ?? null, updatedAt: r.updatedAt });
      }
      out.set(r.studentId, per);
    }
    return out;
  }
}
