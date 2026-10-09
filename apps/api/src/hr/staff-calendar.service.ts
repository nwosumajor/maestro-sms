// =============================================================================
// A member of staff's month, one cell per day
// =============================================================================
// The staff half of the attendance calendar. Same cell meanings and the same
// "what kind of day is this" as a pupil's (`@sms/types/attendance-calendar`,
// `attendance/school-calendar.ts`), so the two calendars cannot disagree about
// which days the school was open.
//
// The evening day-close writes ABSENT / ON_LEAVE for anyone with no clock-in, so
// a past school day with NO row at all is rare: it means the close did not run.
// It is shown as NOT_RECORDED rather than guessed. Today, before the close, is
// PENDING. Days outside the person's employment (before their start date, after
// their end date) are not counted against them.
//
// Read scope mirrors the staff record: `hr.attendance.read` for anybody's, and
// `hr.self` for one's own. A pupil's id is "not found" — a pupil has no staff
// record to show.
// =============================================================================
import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import {
  DEFAULT_STAFF_RESUMPTION,
  dayKind,
  effectiveGraceMinutes,
  monthTotals,
  schoolDateString,
  type AttendanceCalendarDto,
  type AttendanceDayState,
} from "@sms/types";
import { TENANT_DATABASE, type Principal, type TenantDatabase } from "../integrity/integrity.foundation";
import { SchoolRegionService } from "../foundation/school-region.service";
import { calendarFacts, monthParam, noSchoolReason } from "../attendance/school-calendar";
import { NOT_A_STUDENT } from "../common/student-scope";

const iso = (d: Date) => d.toISOString().slice(0, 10);
const STAFF_STATES = new Set(["PRESENT", "LATE", "ABSENT", "ON_LEAVE"]);

@Injectable()
export class StaffCalendarService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    private readonly region: SchoolRegionService,
  ) {}

  /** Anybody's month — `hr.attendance.read` at the route. */
  staffMonth(p: Principal, userId: string, month?: string): Promise<AttendanceCalendarDto> {
    return this.month(p, userId, month);
  }

  /** The caller's own month — `hr.self` at the route. */
  myMonth(p: Principal, month?: string): Promise<AttendanceCalendarDto> {
    return this.month(p, p.userId, month);
  }

  private month(p: Principal, userId: string, month?: string): Promise<AttendanceCalendarDto> {
    return this.db.runAsTenantReadOnly({ schoolId: p.schoolId, userId: p.userId }, async (tx) => {
      const person = await tx.user.findFirst({ where: { id: userId, ...NOT_A_STUDENT }, select: { id: true, name: true } });
      if (!person) throw new NotFoundException("Staff member not found");
      const region = await this.region.inTx(tx, p.schoolId);
      const today = schoolDateString(region.timezone);
      const m = monthParam(month, today);
      const facts = await calendarFacts(tx, region.schoolDays, m);
      const first = new Date(`${facts.days[0]}T00:00:00.000Z`);
      const last = new Date(`${facts.days[facts.days.length - 1]}T00:00:00.000Z`);
      const [rows, employee, school] = await Promise.all([
        tx.staffAttendance.findMany({
          where: { userId, date: { gte: first, lte: last } },
          select: { date: true, status: true, clockInAt: true, clockOutAt: true, note: true, markedById: true },
        }),
        tx.employee.findFirst({ where: { userId }, select: { startDate: true, endDate: true } }),
        tx.school.findFirst({ where: { id: p.schoolId }, select: { staffResumptionTime: true, lateGraceMinutes: true } }),
      ]);
      const markers = await tx.user.findMany({
        where: { id: { in: [...new Set(rows.map((r) => r.markedById))] } },
        select: { id: true, name: true },
      });
      const nameOf = new Map(markers.map((u) => [u.id, u.name]));
      const byDay = new Map(rows.map((r) => [iso(r.date), r]));
      // No employment record: the account is staff all the same, so no day is
      // ruled out — the HR register flags the missing record separately.
      const employed = (date: string) =>
        !employee || (iso(employee.startDate) <= date && (!employee.endDate || date <= iso(employee.endDate)));

      const days = facts.days.map((date) => {
        const r = byDay.get(date);
        const k = dayKind(date, facts);
        let state: AttendanceDayState;
        if (r && STAFF_STATES.has(r.status)) state = r.status as AttendanceDayState;
        else if (k.kind !== "SCHOOL") state = "NO_SCHOOL";
        else if (date > today) state = "FUTURE";
        else if (!employed(date)) state = "NOT_ON_ROLL";
        else if (date === today) state = "PENDING";
        else state = "NOT_RECORDED";
        return {
          date,
          state,
          noSchoolReason: noSchoolReason(k.kind, k.holiday),
          arrivedAt: r?.clockInAt ?? null,
          leftAt: r?.clockOutAt ?? null,
          markedBy: r ? (nameOf.get(r.markedById) ?? null) : null,
          note: r?.note ?? null,
        };
      });
      return {
        month: m,
        subject: { id: person.id, name: person.name, kind: "STAFF" as const },
        days,
        totals: monthTotals(days.map((d) => d.state)),
        today,
        noTermDates: facts.noTermDates,
        resumption: {
          time: school?.staffResumptionTime ?? DEFAULT_STAFF_RESUMPTION,
          graceMinutes: effectiveGraceMinutes(school?.lateGraceMinutes),
        },
      };
    });
  }
}
