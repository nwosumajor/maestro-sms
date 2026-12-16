import { isoDay } from "../common/calendar-day";
import { Body, Controller, Get, Param, Post, Put, Query, UseInterceptors } from "@nestjs/common";
import { IdempotencyInterceptor } from "../common/idempotency.interceptor";
import { MODULES } from "@sms/types";
import { RequireModule } from "../auth/require-module.decorator";
import { z } from "zod";
import { ADMIN_PERMISSIONS, ATTENDANCE_PERMISSIONS, ATTENDANCE_STATUSES } from "@sms/types";
import { RequirePermission } from "../auth/require-permission.decorator";
import { RequireStepUp } from "../auth/require-stepup.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import type { Principal } from "../integrity/integrity.foundation";
import { AttendanceService } from "./attendance.service";
import { AttendanceRollupService } from "./attendance-rollup.service";
import { RegisterReminderService } from "./register-reminder.service";
import { JobRunsService } from "../maintenance/job-runs.service";
import { pageNumber } from "../common/status-filter";
import { AttendanceCalendarService } from "./attendance-calendar.service";
import { SchoolDayService } from "./school-day.service";
import type { AttendanceCalendarDto, ClassAttendanceMonthDto, SchoolAttendanceMonthDto, SchoolDaySettingsDto } from "@sms/types";
import type { AttendanceCompiledDto, AttendanceGrain } from "@sms/types";

/** Query-string numbers arrive as strings; coerce and bound them at the boundary. */
const pageSchema = z.coerce.number().int().min(1).max(100_000).optional();

const markSchema = z.object({
  date: isoDay,
  records: z
    .array(
      z.object({
        studentId: z.string().uuid(),
        status: z.enum(ATTENDANCE_STATUSES),
        note: z.string().max(500).nullish(),
      }),
    )
    .min(1),
});

/**
 * The school's own local hour (0-23) for the register reminder, or NULL to go
 * back to the platform default. Nullable AND required: a screen must be able to
 * say "clear it", which `.optional()` alone cannot express.
 */
const reminderHourSchema = z.object({ hour: z.number().int().min(0).max(23).nullable() });
// Times are validated as HH:MM in the service (one rule for both doors); the
// boundary only bounds the shape. Empty string or null clears a time.
const schoolDaySchema = z.object({
  pupilResumptionTime: z.string().max(5).nullable().optional(),
  staffResumptionTime: z.string().max(5).nullable().optional(),
  lateGraceMinutes: z.number().int().nullable().optional(),
});

@RequireModule(MODULES.ATTENDANCE)
@Controller()
export class AttendanceController {
  constructor(
    private readonly attendance: AttendanceService,
    private readonly rollup: AttendanceRollupService,
    private readonly reminder: RegisterReminderService,
    private readonly jobRuns: JobRunsService,
    private readonly calendar: AttendanceCalendarService,
    private readonly schoolDay: SchoolDayService,
  ) {}

  // --- the attendance calendar -------------------------------------------------
  /** One pupil's month, one cell per day. Same scope as the pupil's register
   *  history: the pupil, their guardians, their teachers, leadership. */
  @Get("students/:studentId/attendance/calendar")
  @RequirePermission(ATTENDANCE_PERMISSIONS.ATTENDANCE_READ)
  pupilCalendar(
    @CurrentPrincipal() p: Principal,
    @Param("studentId") studentId: string,
    @Query("month") month?: string,
  ): Promise<AttendanceCalendarDto> {
    return this.calendar.pupilMonth(p, studentId, month);
  }

  /** A class's month — pupils down the side, days across. Viewing scope of the
   *  class's register. */
  @Get("classes/:classId/attendance/month")
  @RequirePermission(ATTENDANCE_PERMISSIONS.ATTENDANCE_READ)
  classMonth(
    @CurrentPrincipal() p: Principal,
    @Param("classId") classId: string,
    @Query("month") month?: string,
  ): Promise<ClassAttendanceMonthDto> {
    return this.calendar.classMonth(p, classId, month);
  }

  /** Every class's registers for the month — whole-school staff only. */
  @Get("attendance/school-month")
  @RequirePermission(ATTENDANCE_PERMISSIONS.ATTENDANCE_READ)
  schoolMonth(@CurrentPrincipal() p: Principal, @Query("month") month?: string): Promise<SchoolAttendanceMonthDto> {
    return this.calendar.schoolMonth(p, month);
  }

  /** The school day: resumption times and grace. Readable by anyone who reads
   *  attendance, so a teacher can see what "late" was judged against. */
  @Get("attendance/school-day")
  @RequirePermission(ATTENDANCE_PERMISSIONS.ATTENDANCE_READ)
  getSchoolDay(@CurrentPrincipal() p: Principal): Promise<SchoolDaySettingsDto> {
    return this.schoolDay.get(p);
  }

  /** Change the school day — school-wide configuration, the same bar as the
   *  reminder hour: rbac.manage + step-up. */
  @Put("attendance/school-day")
  @RequirePermission(ADMIN_PERMISSIONS.RBAC_MANAGE)
  @RequireStepUp()
  setSchoolDay(
    @CurrentPrincipal() p: Principal,
    @Body(new ZodValidationPipe(schoolDaySchema)) body: z.infer<typeof schoolDaySchema>,
  ): Promise<SchoolDaySettingsDto> {
    return this.schoolDay.set(p, body);
  }

  /** Take/correct a class register for a date. Teacher-of-class scoped. */
  @Post("classes/:classId/attendance")
  @RequirePermission(ATTENDANCE_PERMISSIONS.ATTENDANCE_WRITE)
  // A register taken offline and resent after a dropped reply is acted on
  // ONCE — no second round of absence notices to families.
  @UseInterceptors(IdempotencyInterceptor)
  mark(
    @CurrentPrincipal() p: Principal,
    @Param("classId") classId: string,
    @Body(new ZodValidationPipe(markSchema)) body: z.infer<typeof markSchema>,
  ) {
    return this.attendance.markAttendance(p, classId, body);
  }

  /** A class register for ?date=YYYY-MM-DD, or recent sessions if omitted. */
  @Get("attendance/term-lock")
  @RequirePermission(ATTENDANCE_PERMISSIONS.ATTENDANCE_READ)
  termLock(@CurrentPrincipal() p: Principal) {
    return this.attendance.getTermLock(p);
  }

  /** Who was on the class's roll on ?date=YYYY-MM-DD — the pupils a register for
   *  that day must cover. The register form reads THIS rather than today's class
   *  list, which left out a leaver and included a joiner on a past register. */
  @Get("classes/:classId/attendance/roll")
  @RequirePermission(ATTENDANCE_PERMISSIONS.ATTENDANCE_READ)
  roll(
    @CurrentPrincipal() p: Principal,
    @Param("classId") classId: string,
    @Query(new ZodValidationPipe(z.object({ date: isoDay }))) q: { date: string },
  ) {
    return this.attendance.getRoll(p, classId, q.date);
  }

  @Get("classes/:classId/attendance")
  @RequirePermission(ATTENDANCE_PERMISSIONS.ATTENDANCE_READ)
  classAttendance(
    @CurrentPrincipal() p: Principal,
    @Param("classId") classId: string,
    @Query("date") date?: string,
  ) {
    return this.attendance.getClassAttendance(p, classId, date);
  }

  /** Roll up every ENDED term that has no rollup yet. Idempotent — a term already
   *  rolled up is skipped, so re-running is free. Ended terms are immutable under
   *  the term lock, which is why this can never produce a stale figure. */
  @Post("attendance/rollup/refresh")
  @RequirePermission(ATTENDANCE_PERMISSIONS.ATTENDANCE_WRITE)
  refreshRollup(@CurrentPrincipal() p: Principal) {
    // Recorded like the scheduled run, so the jobs console shows one history
    // rather than a nightly sweep and an invisible manual one beside it.
    return this.jobRuns.record("attendance.rollup", "MANUAL", () => this.rollup.refreshEndedTerms(p));
  }

  /**
   * Remind THIS SCHOOL's class teachers about registers still outstanding today.
   *
   * SCOPED TO THE CALLER'S OWN SCHOOL. The sweep behind it is cross-tenant, and
   * a per-school permission that fires a fleet-wide job is the defect
   * `a-fleet-sweep-one-school-could-fire` records — one registrar's press
   * alerting 499 other schools' staff.
   *
   * `force` runs it outside the school's reminder hour, which is what makes the
   * button useful: pressing it at 09:00 should do something.
   */
  @Post("attendance/register-reminder/run")
  @RequirePermission(ATTENDANCE_PERMISSIONS.ATTENDANCE_WRITE)
  runRegisterReminder(@CurrentPrincipal() p: Principal) {
    return this.jobRuns.record("attendance.registerReminder", "MANUAL", () =>
      this.reminder.run({ onlySchoolId: p.schoolId, force: true }),
    );
  }

  /**
   * The school's own reminder hour. Read is `attendance.read` (the board shows
   * it); the WRITE is school-wide configuration, so it takes `rbac.manage` and
   * step-up — the same bar the MFA policy and the money-policy card use, and
   * deliberately NOT `attendance.write`, which a class teacher holds.
   */
  @Get("attendance/reminder-hour")
  @RequirePermission(ATTENDANCE_PERMISSIONS.ATTENDANCE_READ)
  reminderHour(@CurrentPrincipal() p: Principal) {
    return this.reminder.getHour(p);
  }

  @Put("attendance/reminder-hour")
  @RequirePermission(ADMIN_PERMISSIONS.RBAC_MANAGE)
  @RequireStepUp()
  setReminderHour(
    @CurrentPrincipal() p: Principal,
    @Body(new ZodValidationPipe(reminderHourSchema)) body: z.infer<typeof reminderHourSchema>,
  ) {
    // NULL clears it back to the platform default; that is a different answer
    // from "leave it alone", and a screen must be able to say both.
    return this.reminder.setHour(p, body.hour);
  }

  /** Attendance BY CLASS over a window — the senior-staff overview. Each row says
   *  whether THIS caller may take that class's register, so the UI never offers a
   *  button the API would refuse.
   *
   *  `?termId=` names a term (including one from years ago); an ENDED term is served
   *  from the rollup rather than by scanning its registers. Raw `from`/`to` still
   *  work for an arbitrary window and are always computed live. */
  @Get("attendance/by-class")
  @RequirePermission(ATTENDANCE_PERMISSIONS.ATTENDANCE_READ)
  byClass(
    @CurrentPrincipal() p: Principal,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("termId") termId?: string,
  ) {
    return this.attendance.getClassAttendance_Grouped(p, { from, to, termId });
  }

  /** The school's terms, newest first, flagged with whether each is rolled up.
   *  Feeds the term selector — this is what makes a register from five years ago
   *  reachable at all. */
  @Get("attendance/terms")
  @RequirePermission(ATTENDANCE_PERMISSIONS.ATTENDANCE_READ)
  terms(@CurrentPrincipal() p: Principal) {
    return this.attendance.listTerms(p);
  }

  /** Which of the caller's classes have no register for ?date= (default today).
   *  Teacher -> their classes; whole-school staff -> every class. */
  @Get("attendance/registers")
  @RequirePermission(ATTENDANCE_PERMISSIONS.ATTENDANCE_READ)
  registers(@CurrentPrincipal() p: Principal, @Query("date") date?: string) {
    return this.attendance.getRegisterStatus(p, date);
  }

  /** A student's attendance history, PAGED with the true total. Relationship-scoped
   *  (staff/teacher/parent/self). Was capped at 200 rows — about one school year —
   *  with nothing on screen to say the rest existed. */
  @Get("students/:studentId/attendance")
  @RequirePermission(ATTENDANCE_PERMISSIONS.ATTENDANCE_READ)
  studentAttendance(
    @CurrentPrincipal() p: Principal,
    @Param("studentId") studentId: string,
    @Query("page", new ZodValidationPipe(pageSchema)) page?: number,
    @Query("pageSize", new ZodValidationPipe(pageSchema)) pageSize?: number,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    return this.attendance.getStudentAttendance(p, studentId, { page, pageSize, from, to });
  }

  /** A student's current-term totals (% present, absences, lates). Same scoping. */
  /**
   * A pupil's attendance COMPILED — per month, per term or per session.
   *
   * `attendance.read` and the SAME `assertCanAccessStudent` the day list uses,
   * so the rule is inherited rather than restated: school-wide roles see every
   * pupil, a teacher only pupils in classes they teach, a parent their own
   * children, a pupil themselves, anyone else a 404. A second copy of a
   * visibility rule is how the two come to disagree in silence.
   */
  @Get("students/:studentId/attendance/compiled")
  @RequirePermission(ATTENDANCE_PERMISSIONS.ATTENDANCE_READ)
  studentCompiled(
    @CurrentPrincipal() p: Principal,
    @Param("studentId") studentId: string,
    @Query("grain") grain?: string,
    @Query("page") page?: string,
  ): Promise<AttendanceCompiledDto> {
    return this.attendance.compiledHistory(p, studentId, {
      grain: grain as AttendanceGrain | undefined,
      page: pageNumber(page),
    });
  }

  @Get("students/:studentId/attendance/summary")
  @RequirePermission(ATTENDANCE_PERMISSIONS.ATTENDANCE_READ)
  studentSummary(@CurrentPrincipal() p: Principal, @Param("studentId") studentId: string) {
    return this.attendance.getStudentSummary(p, studentId);
  }
}
