// =============================================================================
// The register nobody took, and nobody was told about
// =============================================================================
// A school's attendance register is its record that a child arrived. When one is
// never taken, an unrecorded absence is indistinguishable from a pupil who was
// present — and after `STALE_REGISTER_DAYS` the only way to correct it is a
// maker-checker amendment signed by a second person. So the gap is worth
// catching on the DAY, and until now nothing did: the only attendance
// notification the platform sent went to GUARDIANS, about a child already marked
// absent. The teacher who had not marked anybody heard nothing at all.
//
// This sweep tells each class teacher, once, that their register is outstanding.
//
// WHY HOURLY FOR A DAILY REMINDER. A fleet spans timezones, so there is no one
// moment that is mid-afternoon everywhere: the same UTC instant is 14:00 in
// Lagos, 09:00 in Toronto and 22:00 in Singapore. The sweep runs every hour and
// acts on a school ONLY when that school's LOCAL clock reads
// REGISTER_REMINDER_LOCAL_HOUR — so each school is reminded once, in its own
// afternoon, and exactly one of the twenty-four ticks does the work. The same
// reasoning the overdue-boarder sweep already records.
//
// WHAT IT DOES NOT DO. It does not mark, chase, escalate, or record anything
// against a teacher. It is a reminder, and a reminder that repeats every hour
// until somebody acts trains people to dismiss it.
// =============================================================================

import { Inject, Injectable, Logger, ServiceUnavailableException } from "@nestjs/common";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantDatabase,
} from "../integrity/integrity.foundation";
import { NotificationService } from "../notifications/notification.service";
import { SYSTEM_ACTOR_ID } from "../billing/billing.constants";
import { isSchoolDay, resolveRegion, schoolTimeString } from "@sms/types";
import { outsideTermDates, reminderOffReason } from "./register-window";

import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
/**
 * The school's own local hour at which a missing register is worth a nudge.
 *
 * Mid-afternoon: late enough that a morning register really is overdue, early
 * enough that the teacher is still on site and can fix it today rather than
 * needing an amendment.
 */
export const REGISTER_REMINDER_LOCAL_HOUR = 14;

/**
 * The hour this school is reminded at, in its OWN local time.
 *
 * A constant was right for one school and wrong for a fleet: a morning-shift
 * school wants chasing before break, an afternoon-shift one hours later. Null
 * keeps the platform default, so nothing moves for anybody already live, and an
 * out-of-range value is IGNORED rather than obeyed — a stored 25 would mean a
 * school silently never reminded, which is the failure mode this whole sweep
 * exists to make visible.
 */
export function reminderHourFor(school: { registerReminderHour?: number | null }): number {
  const h = school.registerReminderHour;
  return typeof h === "number" && Number.isInteger(h) && h >= 0 && h <= 23 ? h : REGISTER_REMINDER_LOCAL_HOUR;
}

export interface RegisterReminderResult {
  /** Schools whose local clock matched the reminder hour on this tick. */
  schools: number;
  /** Registers outstanding across those schools. */
  outstanding: number;
  /**
   * TEACHERS TOLD — not registers iterated. A teacher with three untaken
   * classes is one person notified, and counting the classes would report three
   * people reminded when one was. The rule this repo records as "a counter must
   * count what was delivered".
   */
  notified: number;
  /**
   * Outstanding registers belonging to a class with no ACTIVE class teacher.
   * Nobody can be reminded about these, and they are the ones most likely to go
   * on being missed — so they are named rather than folded into `skipped`.
   */
  unreachable: number;
  /** Schools this run could not process. Not `skipped`: this is work it failed. */
  failed: number;
  /** Schools it looked at and correctly did nothing for (weekend, out of term). */
  skipped: number;
}

@Injectable()
export class RegisterReminderService {

  private readonly logger = new Logger(RegisterReminderService.name);

  constructor(
    @Inject(PrivilegedDatabaseService) private readonly db: PrivilegedDatabaseService,
    private readonly notifications: NotificationService,
    // For the SETTING write only: the sweep itself is cross-tenant and
    // privileged, but changing a school's reminder hour is an ordinary
    // tenant-scoped mutation and has to leave a trail like every other one.
    @Inject(TENANT_DATABASE) private readonly tenant: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
  ) {}

  /**
   * Read and set the school's own reminder hour.
   *
   * A COLUMN NOTHING CAN WRITE IS A SETTING NOBODY HAS — the defect
   * `a-field-no-screen-can-fill-in` names. The hour lives on the RLS-exempt
   * `school` registry, where the app role is SELECT-only, so the write goes
   * through the privileged client exactly as the money-policy card's does.
   *
   * Null CLEARS it back to the platform default; that is a different answer
   * from "leave it alone" and both have to be expressible, or a school can set
   * an hour and never unset it.
   */
  @RunsPrivileged()
  async getHour(p: Principal): Promise<{ hour: number | null; effectiveHour: number }> {
    const client = this.db.client;
    if (!client) return { hour: null, effectiveHour: REGISTER_REMINDER_LOCAL_HOUR };
    const row = (await client.school.findFirst({
      where: { id: p.schoolId },
      select: { registerReminderHour: true },
    })) as { registerReminderHour: number | null } | null;
    return { hour: row?.registerReminderHour ?? null, effectiveHour: reminderHourFor(row ?? {}) };
  }

  @RunsPrivileged()
  async setHour(p: Principal, hour: number | null): Promise<{ hour: number | null; effectiveHour: number }> {
    const client = this.db.client;
    if (!client) {
      throw new ServiceUnavailableException("Changing the reminder hour requires the privileged database configuration");
    }
    await client.school.update({ where: { id: p.schoolId }, data: { registerReminderHour: hour } });
    // EVERY MUTATION LEAVES A TRAIL. The write goes through the privileged
    // client because `school` is SELECT-only for the app role; the audit row is
    // written as the tenant, exactly as the money-policy card's is.
    await this.tenant.runAsTenant({ schoolId: p.schoolId, userId: p.userId }, (tx) =>
      this.audit.record(
        {
          actorId: p.userId,
          action: "attendance.reminder_hour.set",
          entity: "school",
          entityId: p.schoolId,
          schoolId: p.schoolId,
          metadata: { hour },
        },
        tx,
      ),
    );
    this.logger.log(`Register reminder hour for ${p.schoolId} set to ${hour ?? "the platform default"}.`);
    return { hour, effectiveHour: reminderHourFor({ registerReminderHour: hour }) };
  }

  /**
   * One tick. Cross-tenant and privileged, like the dunning, staff-document and
   * overdue-boarder sweeps.
   *
   * `onlySchoolId` scopes it to a single school for the manual trigger — a
   * registrar pressing "run now" must not reach across the fleet, the defect
   * `a-fleet-sweep-one-school-could-fire` exists for.
   */
  @RunsPrivileged({ timeoutMs: 600_000 })
  async run(opts: { onlySchoolId?: string; force?: boolean } = {}): Promise<RegisterReminderResult> {
    const client = this.db.client;
    const out: RegisterReminderResult = {
      schools: 0,
      outstanding: 0,
      notified: 0,
      unreachable: 0,
      failed: 0,
      skipped: 0,
    };
    if (!client) {
      this.logger.warn("Register reminder: no privileged database URL — sweep disabled.");
      return out;
    }

    const schools = (await client.school.findMany({
      where: {
        status: "ACTIVE",
        isPlatform: false,
        ...(opts.onlySchoolId ? { id: opts.onlySchoolId } : {}),
      },
      select: { id: true, name: true, country: true, timezone: true, registerReminderHour: true },
    })) as Array<{
      id: string;
      name: string;
      country: string | null;
      timezone: string | null;
      registerReminderHour: number | null;
    }>;

    for (const school of schools) {
      try {
        // THE WHOLE REGION, not just the zone: the school WEEK comes from the
        // country too, and reading only the timezone is how the weekend came to
        // be hard-coded in the first place.
        const region = resolveRegion(school);
        const tz = region.timezone;
        // The SCHOOL's clock, not the server's. `schoolTimeString` gives the
        // local wall time; the hour is what decides whether this is the tick.
        const local = schoolTimeString(tz, new Date()); // "YYYY-MM-DD HH:mm"
        const localDate = local.slice(0, 10);
        const localHour = Number(local.slice(11, 13));
        if (!opts.force && localHour !== reminderHourFor(school)) continue;

        out.schools += 1;

        // IS THIS A DAY WORTH CHASING? Decided by `reminderOffReason`, the ONE
        // definition — the board on /attendance asks the same function, so it
        // cannot tell a head that registers are being chased while this sweep
        // quietly skips the school.
        const day = new Date(`${localDate}T00:00:00.000Z`);
        const [term, holiday] = await Promise.all([
          client.term.findFirst({
            where: { schoolId: school.id, isCurrent: true },
            select: { startDate: true, endDate: true },
          }) as Promise<{ startDate: Date | null; endDate: Date | null } | null>,
          // HOLIDAYS, which this sweep did not know about at all until it began
          // sharing the predicate: it would have reminded every teacher in the
          // school on a mid-term break.
          client.schoolHoliday.findFirst({
            where: { schoolId: school.id, startDate: { lte: day }, endDate: { gte: day } },
            select: { name: true },
          }) as Promise<{ name: string } | null>,
        ]);
        const off = reminderOffReason({
          isSchoolDay: isSchoolDay(localDate, region.schoolDays),
          hasCurrentTerm: !!term,
          outsideTermDates: outsideTermDates(term, day),
          holiday: !!holiday,
        });
        if (off) {
          out.skipped += 1;
          continue;
        }

        const missing = await this.outstandingFor(client, school.id, localDate);
        out.outstanding += missing.length;
        if (missing.length === 0) continue;

        // ONE NOTIFICATION PER TEACHER, listing their classes — not one per
        // class. Three separate messages about three registers is the shape
        // people mute.
        const byTeacher = new Map<string, string[]>();
        for (const m of missing) {
          if (!m.teacherId) {
            out.unreachable += 1;
            continue;
          }
          byTeacher.set(m.teacherId, [...(byTeacher.get(m.teacherId) ?? []), m.className]);
        }
        if (byTeacher.size === 0) continue;

        // ONLY SOMEBODY STILL HERE. Addressing a leaver is addressing nobody,
        // and it would report them as reminded.
        const active = (await client.user.findMany({
          where: { id: { in: [...byTeacher.keys()] }, status: "ACTIVE" },
          select: { id: true },
        })) as Array<{ id: string }>;
        const activeIds = new Set(active.map((a) => a.id));
        for (const [teacherId, classes] of byTeacher) {
          if (!activeIds.has(teacherId)) {
            out.unreachable += classes.length;
            byTeacher.delete(teacherId);
          }
        }

        for (const [teacherId, classes] of byTeacher) {
          const names = classes.sort().join(", ");
          await this.notifications.enqueue(
            { schoolId: school.id, userId: SYSTEM_ACTOR_ID },
            {
              recipientId: teacherId,
              type: "ATTENDANCE_REGISTER_DUE",
              title: classes.length === 1 ? "Register not taken" : `${classes.length} registers not taken`,
              // Says WHICH classes and WHY it matters now, because "please take
              // your register" is a message people learn to skim.
              body:
                `No attendance has been recorded today for ${names}. ` +
                `An absence nobody records looks the same as a pupil who was present, ` +
                `and after seven days a correction needs a second member of staff to approve it.`,
              data: { date: localDate, classes },
            },
          );
          out.notified += 1;
        }
      } catch (err) {
        // PER SCHOOL, and COUNTED. One school's failure must not end the
        // fleet's sweep, and a count nobody surfaces is a count nobody acts on.
        out.failed += 1;
        this.logger.error(`Register reminder failed for ${school.name} (${school.id}): ${String(err)}`);
      }
    }

    const line =
      `Register reminder: schools=${out.schools} outstanding=${out.outstanding} ` +
      `notified=${out.notified} unreachable=${out.unreachable} failed=${out.failed} skipped=${out.skipped}`;
    if (out.failed > 0 || out.unreachable > 0) this.logger.warn(line);
    else this.logger.log(line);
    return out;
  }

  /**
   * Classes with pupils on roll and NO register for the day.
   *
   * Batched: one query for the classes, one for the day's sessions, one for the
   * enrolment counts — never one per class. A class with nobody enrolled is not
   * an outstanding register; it is an empty class.
   */
  private async outstandingFor(
    client: NonNullable<PrivilegedDatabaseService["client"]>,
    schoolId: string,
    localDate: string,
  ): Promise<Array<{ classId: string; className: string; teacherId: string | null }>> {
    const date = new Date(`${localDate}T00:00:00.000Z`);
    const classes = (await client.class.findMany({
      where: { schoolId },
      select: { id: true, name: true, supervisorId: true },
    })) as Array<{ id: string; name: string; supervisorId: string | null }>;
    if (classes.length === 0) return [];
    const ids = classes.map((c) => c.id);

    const [sessions, enrolled] = await Promise.all([
      // TAKEN registers only (`takenAt`): a register the scan desk started when
      // one pupil checked in is still OUTSTANDING, and one early scan used to
      // stop the class teacher being reminded at all.
      client.attendanceSession.findMany({ where: { schoolId, classId: { in: ids }, date, takenAt: { not: null } }, select: { classId: true } }) as Promise<
        Array<{ classId: string }>
      >,
      client.enrollment.groupBy({
        by: ["classId"],
        where: { schoolId, classId: { in: ids }, status: "ACTIVE" },
        _count: { _all: true },
      } as never) as unknown as Promise<Array<{ classId: string; _count: { _all: number } }>>,
    ]);
    const taken = new Set(sessions.map((s) => s.classId));
    const roll = new Map(enrolled.map((e) => [e.classId, e._count._all]));

    return classes
      .filter((c) => !taken.has(c.id) && (roll.get(c.id) ?? 0) > 0)
      .map((c) => ({ classId: c.id, className: c.name, teacherId: c.supervisorId }));
  }
}
