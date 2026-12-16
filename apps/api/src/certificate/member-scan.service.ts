// =============================================================================
// Member scan lookup
// =============================================================================
// Resolves a SCANNED ID-card code (the member's global `uniqueId`, encoded in
// the card QR) to a member of the SCANNER's OWN school — for library, attendance,
// exam-hall and gate desks.
//
// SECURITY:
//  * TENANT-SCOPED. The lookup runs inside runAsTenant, so RLS confines it to the
//    caller's school. A uniqueId that belongs to ANOTHER school resolves to
//    nothing and returns 404 — never 403 — so a scanner cannot probe whether a
//    code exists elsewhere on the platform (Golden Rule: no cross-tenant
//    existence disclosure).
//  * ROSTER-LEVEL ONLY. Returns name, role, admission number, class and account
//    status — the same information the scanning staff already see on a class
//    list. NEVER medical records or other sensitive PII.
//  * AUDITED. Every scan is logged (who scanned which member).
//  * PERMISSION-GATED at the controller with `member.scan`.
// =============================================================================
import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import type {
  ScanDirectoryDto,
  MemberScanDto,
  ScanEventDto,
  ScanPurpose,
  ScanRecordResultDto,
  ScanDayDto,
} from "@sms/types";
import { SCAN_PURPOSES, isLateArrival, isScanPurpose, minutesToHhmm, schoolMinutesOfDay, schoolToday } from "@sms/types";

/** A movement log is read to answer a question, not to be scrolled. Bounded on
 *  the largest table the platform stores. */
const SCAN_HISTORY_CAP = 200;
import { randomUUID } from "node:crypto";
import { registerClosedReason } from "../attendance/register-window";
import { resolveOccurredAt } from "../common/occurred-at";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
  type TenantTx,
} from "../integrity/integrity.foundation";
import { SchoolRegionService } from "../foundation/school-region.service";

@Injectable()
export class MemberScanService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly region: SchoolRegionService,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  /** Resolve a scanned code to a member of the caller's school, or 404. */
  async resolve(p: Principal, rawCode: string): Promise<MemberScanDto> {
    return this.db.runAsTenant(this.ctx(p), (tx) =>
      this.resolveInTx(tx, p, rawCode, true),
    );
  }

  /**
   * RECORD an action for a scanned member: writes an append-only scan_event and,
   * for CHECK_IN of a student, marks them present in today's class register.
   * Same tenant-scoping and audit as resolve().
   */
  async record(
    p: Principal,
    rawCode: string,
    purpose: ScanPurpose,
    note: string | null,
    occurredAtRaw?: string | null,
  ): Promise<ScanRecordResultDto> {
    // WHEN the scan happened — now, or the moment a device recorded it while
    // offline (bounded: common/occurred-at.ts). Everything below is decided at
    // THAT moment: the day it files against, late-or-on-time, the calendar.
    const { at: scannedAt, offline } = resolveOccurredAt(occurredAtRaw);
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const member = await this.resolveInTx(tx, p, rawCode, false);

      // THE SAME SCAN, ARRIVING TWICE. A desk whose reply was lost keeps the
      // scan and sends it again later with the SAME moment. Identical member,
      // desk, purpose and instant is that scan, not a second movement — so it
      // is answered, not written. Only asked when the desk stated the moment.
      // Seeks on (schoolId, createdAt) with an EQUALITY on the instant, so the
      // cost never grows with a pupil's years of scans.
      if (occurredAtRaw) {
        const already = await tx.scanEvent.findFirst({
          where: { createdAt: scannedAt, memberId: member.userId, scannedById: p.userId, purpose },
          select: { id: true },
        });
        if (already) {
          return {
            member,
            purpose,
            recorded: true,
            attendanceMarkedClass: null,
            attendanceStatus: null,
            attendanceNote: "Already recorded — this scan reached the school earlier.",
          };
        }
      }

      await tx.scanEvent.create({
        data: {
          schoolId: p.schoolId,
          memberId: member.userId,
          scannedById: p.userId,
          purpose,
          note: note?.trim() || null,
          // The movement's own time, so "who came through the gate today"
          // reads an offline scan on the day it happened.
          createdAt: scannedAt,
        },
      });

      let attendanceMarkedClass: string | null = null;
      let attendanceStatus: "PRESENT" | "LATE" | null = null;
      let attendanceNote: string | null = null;

      // CHECK_IN of a STUDENT marks them present for the day. A central scan desk
      // is a deliberate, authorised check-in point (member.scan gated) — hence
      // this bypasses the per-class teacher restriction; takenById records who.
      if (purpose === "CHECK_IN") {
        if (member.role !== "student") {
          attendanceNote =
            "Not a student — movement recorded, no register marked.";
        } else {
          const enrolment = await tx.enrollment.findFirst({
            where: { studentId: member.userId, status: "ACTIVE" },
            select: { classId: true, class: { select: { name: true } } },
          });
          if (!enrolment) {
            attendanceNote = "No active class — attendance not marked.";
          } else {
            // The SCHOOL's calendar day. A gate scan at 07:30 in Singapore is
            // 23:30 the previous day in UTC — it was marking pupils present for
            // yesterday, on the one record that says who was physically there.
            const tz = (await this.region.inTx(tx, p.schoolId)).timezone;
            // `today` is the day the scan HAPPENED (offline scans arrive later);
            // the term lock is judged from the real today, as a register is.
            const today = schoolToday(tz, scannedAt);
            const realToday = schoolToday(tz);
            // IS TODAY A DAY A REGISTER MAY BE TAKEN AT ALL?
            //
            // The register screen asks this on two adjacent lines and the scan
            // desk asked neither, so a gate scan wrote a register on a declared
            // holiday, and on a day outside the current term — both of which
            // `markAttendance` refuses outright.
            //
            // RECORDED, NOT REFUSED. The movement is the thing a gate terminal
            // exists to capture and it must survive whatever the calendar says;
            // the note explains why no register was marked, in the same shape as
            // the "Not a student" and "No active class" arms above.
            const closed = await registerClosedReason(tx, today, realToday);
            if (closed) {
              attendanceNote = `${closed.reason} Movement recorded.`;
            } else {
              const session = await tx.attendanceSession.upsert({
                where: {
                  classId_date: { classId: enrolment.classId, date: today },
                },
                update: {},
                create: {
                  schoolId: p.schoolId,
                  classId: enrolment.classId,
                  date: today,
                  takenById: p.userId,
                },
                select: { id: true },
              });
              // `date` IS NOT OPTIONAL HERE. attendance_record is RANGE-partitioned
              // on it, so Postgres forces the partition key into the unique
              // constraint: the target is (sessionId, studentId, date). This upsert
              // was a copy of the register's own, named neither, and every student
              // check-in failed 42P10 — inside runAsTenant, so the scan_event and
              // the audit row rolled back with it and the desk recorded nothing.
              //
              // A SCAN NEVER OVERWRITES THE REGISTER. It used to set PRESENT on
              // conflict, so a pupil the teacher had marked ABSENT, LATE or
              // EXCUSED became PRESENT the moment they passed the gate — a late
              // arrival erased as on time, an authorised absence erased
              // entirely, and nothing said so. The register is the teacher's
              // attestation of the room; the scan only fills a blank, and the
              // scan_event above keeps the movement whatever happens here.
              //
              // LATE OR ON TIME — decided HERE, at the one moment an arrival
              // time is actually known, against the school's resumption time +
              // grace on the SCHOOL's clock. No resumption time set: never late
              // (a rule the school has not stated is not enforced for it). The
              // arrival time is kept either way, so the calendar can show it.
              const arrivedAt = scannedAt;
              const region = await this.region.inTx(tx, p.schoolId);
              const day = await tx.school.findFirst({
                where: { id: p.schoolId },
                select: { pupilResumptionTime: true, lateGraceMinutes: true },
              });
              const localMinutes = schoolMinutesOfDay(region.timezone, arrivedAt);
              const late = isLateArrival(localMinutes, day?.pupilResumptionTime, day?.lateGraceMinutes);
              const status = late ? "LATE" : "PRESENT";
              const note = late
                ? `scan check-in at ${minutesToHhmm(localMinutes)}, after the ${day?.pupilResumptionTime} resumption`
                : "scan check-in";
              const inserted = await tx.$executeRaw`
              INSERT INTO "attendance_record" ("id","schoolId","sessionId","studentId","status","note","arrivedAt","date","createdAt","updatedAt")
              VALUES (${randomUUID()}::uuid, ${p.schoolId}::uuid, ${session.id}::uuid, ${member.userId}::uuid, ${status}::"AttendanceStatus", ${note}, ${arrivedAt}, ${today}::date, now(), now())
              ON CONFLICT ("sessionId","studentId","date") DO NOTHING
            `;
              if (inserted > 0) {
                attendanceMarkedClass = enrolment.class?.name ?? null;
                attendanceStatus = status;
                if (late) attendanceNote = `Arrived ${minutesToHhmm(localMinutes)}, after the ${day?.pupilResumptionTime} resumption.`;
              } else {
                const existing = (await tx.attendanceRecord.findFirst({
                  where: { sessionId: session.id, studentId: member.userId, date: today },
                  select: { status: true },
                })) as { status: string } | null;
                attendanceNote =
                  existing?.status === "PRESENT"
                    ? "Already marked present today — nothing changed."
                    : `Already marked ${(existing?.status ?? "on the register").toLowerCase()} on today's register — ` +
                      "the scan did not change it. The class teacher can correct the register.";
              }
            }
          }
        }
      }

      await this.audit.record(
        {
          actorId: p.userId,
          action: "member.scan.record",
          entity: "scan_event",
          entityId: member.userId,
          schoolId: p.schoolId,
          metadata: {
            uniqueId: member.uniqueId,
            purpose,
            // A scan saved on a device while offline says so, and when it happened.
            ...(offline ? { offline: true, occurredAt: scannedAt.toISOString() } : {}),
            attendanceMarkedClass,
            attendanceStatus,
          },
        },
        tx,
      );

      return {
        member,
        purpose,
        recorded: true as const,
        attendanceMarkedClass,
        attendanceStatus,
        attendanceNote,
      };
    });
  }

  /** Shared resolve: tenant-scoped lookup + optional audit (GET path only). */
  /**
   * The desk's OFFLINE list (ScanDirectoryDto). ONE SET-BASED query (no per-row
   * lookups: at 0.06ms a pupil those made a 45,000-pupil school ~3s), bounded by the
   * school's ACTIVE membership — never by its age: leavers are not in it. RLS
   * confines it to the caller's school. Audited, because it names every pupil.
   */
  async directory(p: Principal): Promise<ScanDirectoryDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{ code: string; name: string; role: string | null; admission: string | null; className: string | null }>
      >`
        WITH enr AS (
          SELECT DISTINCT ON (e."studentId") e."studentId", c.name
            FROM enrollment e JOIN class c ON c.id = e."classId"
           WHERE e.status = 'ACTIVE'
           ORDER BY e."studentId", e."enrolledAt" DESC
        ), roles AS (
          SELECT ur."userId", bool_or(r.name = 'student') AS "isStudent", min(r.name) AS "firstRole"
            FROM user_role ur JOIN role r ON r.id = ur."roleId"
           GROUP BY ur."userId"
        )
        SELECT u."uniqueId" AS code, u.name,
               CASE WHEN ro."isStudent" THEN 'student' ELSE ro."firstRole" END AS role,
               sp."admissionNumber" AS admission,
               enr.name AS "className"
          FROM "user" u
          LEFT JOIN roles ro ON ro."userId" = u.id
          LEFT JOIN student_profile sp ON sp."studentId" = u.id
          LEFT JOIN enr ON enr."studentId" = u.id
         WHERE u.status = 'ACTIVE'
         ORDER BY u.name, u.id`;
      const classes: string[] = [];
      const index = new Map<string, number>();
      const members = rows.map((r): [string, string, string, string | null, number] => {
        let ci = -1;
        if (r.className) {
          ci = index.get(r.className) ?? -1;
          if (ci < 0) {
            ci = classes.push(r.className) - 1;
            index.set(r.className, ci);
          }
        }
        return [r.code, r.name, r.role ?? "member", r.admission, ci];
      });
      await this.audit.record(
        { actorId: p.userId, action: "member.scan.directory", entity: "school", entityId: p.schoolId, schoolId: p.schoolId, metadata: { members: members.length } },
        tx,
      );
      return { generatedAt: new Date(), classes, members };
    });
  }

  private async resolveInTx(
    tx: TenantTx,
    p: Principal,
    rawCode: string,
    auditLookup: boolean,
  ): Promise<MemberScanDto> {
    const code = rawCode.trim();
    {
      // RLS scopes this to the caller's school; a foreign uniqueId matches nothing.
      const user = await tx.user.findFirst({
        where: { uniqueId: code },
        select: {
          id: true,
          uniqueId: true,
          name: true,
          status: true,
          roles: { select: { role: { select: { name: true } } } },
          studentProfile: { select: { admissionNumber: true } },
        },
      });
      if (!user) {
        // 404, not 403: do not disclose that the code exists in another tenant.
        throw new NotFoundException("No member with that code in this school");
      }

      const roleNames = user.roles.map((r) => r.role.name);
      const role = roleNames.includes("student")
        ? "student"
        : (roleNames.find((r) => r !== "student") ?? roleNames[0] ?? "member");

      // Class name for a student (their current enrolment), best-effort.
      let className: string | null = null;
      const enrolment = await tx.enrollment.findFirst({
        where: { studentId: user.id, status: "ACTIVE" },
        select: { class: { select: { name: true } } },
      });
      className = enrolment?.class?.name ?? null;

      if (auditLookup) {
        await this.audit.record(
          {
            actorId: p.userId,
            action: "member.scan",
            entity: "user",
            entityId: user.id,
            schoolId: p.schoolId,
            metadata: { uniqueId: user.uniqueId },
          },
          tx, // REQUIRED — record() drops the entry without the active tx.
        );
      }

      return {
        userId: user.id,
        uniqueId: user.uniqueId,
        name: user.name,
        role,
        admissionNumber: user.studentProfile?.admissionNumber ?? null,
        className,
        status: user.status,
      };
    }
  }

  /**
   * WHEN DID THIS PERSON COME AND GO.
   *
   * `scan_event` was written on every scan and read by nothing — no endpoint,
   * no query, no export. A school could scan a child out at the gate and then
   * had no way to ask when they left, which is the only question a gate log
   * exists to answer. The table already carried the indexes such a reader
   * needs, `(schoolId, memberId)` and `(schoolId, createdAt)`, so it was
   * designed to be read and the readers were simply never written.
   *
   * // SECURITY: this is movement data about a minor, so the read is AUDITED
   * like every other read of a pupil's record (Golden Rule #5). RLS scopes it
   * to the caller's school; the `member.scan` permission — the one that already
   * governs the desk — decides who may ask.
   *
   * Bounded by DAYS and by rows: on the largest table the platform stores,
   * "everything for this pupil" is not a query anyone should be able to ask by
   * accident.
   */
  async history(
    p: Principal,
    memberId: string,
    days = 30,
  ): Promise<ScanEventDto[]> {
    const window = Math.min(Math.max(days, 1), 180);
    const since = new Date(Date.now() - window * 86_400_000);
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const member = await tx.user.findFirst({
        where: { id: memberId },
        select: { id: true },
      });
      // 404-not-403: whether a member of another school exists is not something
      // this answers.
      if (!member) throw new NotFoundException("Member not found");
      const rows = (await tx.scanEvent.findMany({
        where: { memberId, createdAt: { gte: since } },
        orderBy: { createdAt: "desc" },
        take: SCAN_HISTORY_CAP,
      })) as Array<{
        id: string;
        memberId: string;
        scannedById: string;
        purpose: string;
        note: string | null;
        createdAt: Date;
      }>;
      await this.audit.record(
        {
          actorId: p.userId,
          action: "member.scan.history",
          entity: "scan_event",
          entityId: memberId,
          schoolId: p.schoolId,
          metadata: { days: window, rows: rows.length },
        },
        tx,
      );
      return this.decorate(tx, rows);
    });
  }

  /**
   * The day at the desk — every scan, newest first.
   *
   * The other question a gate log answers: who is on the premises, and what has
   * the desk been doing. Uses the `(schoolId, createdAt)` index.
   */
  async today(
    p: Principal,
    opts: { purpose?: ScanPurpose; page?: number } = {},
  ): Promise<ScanDayDto> {
    const page = Math.max(1, opts.page ?? 1);
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const { timezone } = await this.region.forSchool(p.schoolId);
      // The SCHOOL's day, not the server's UTC one — the same rule the register
      // and the term lock use.
      const start = schoolToday(timezone);
      const dayWhere = { createdAt: { gte: start } };
      const where = { ...dayWhere, ...(opts.purpose ? { purpose: opts.purpose } : {}) };

      // COUNTS OVER THE WHOLE DAY, never narrowed by the page or the filter.
      // This is what makes the cap survivable: the desk can answer "who is on
      // the premises" without paging thousands of rows, which is the question
      // it could not answer at all when 200 newest rows held zero check-ins.
      const grouped = await tx.scanEvent.groupBy({
        by: ["purpose"],
        where: dayWhere,
        _count: { _all: true },
      });
      const counts = Object.fromEntries(SCAN_PURPOSES.map((k) => [k, 0])) as Record<ScanPurpose, number>;
      for (const g of grouped as Array<{ purpose: string; _count: { _all: number } }>) {
        // A purpose the catalogue no longer knows is DROPPED rather than
        // widening the record: `counts` is typed against SCAN_PURPOSES.
        if (isScanPurpose(g.purpose)) counts[g.purpose] = g._count._all;
      }

      const [rows, total] = await Promise.all([
        tx.scanEvent.findMany({
          where,
          // Newest-first is right for a live desk log, and the cap is now safe
          // because the totals say what is behind it and the filter reaches it.
          // `id` breaks ties: a handheld scanner fires several times a second.
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: SCAN_HISTORY_CAP,
          skip: (page - 1) * SCAN_HISTORY_CAP,
        }),
        tx.scanEvent.count({ where }),
      ]) as [Array<{
        id: string;
        memberId: string;
        scannedById: string;
        purpose: string;
        note: string | null;
        createdAt: Date;
      }>, number];
      await this.audit.record(
        {
          actorId: p.userId,
          action: "member.scan.today",
          entity: "scan_event",
          entityId: p.schoolId,
          schoolId: p.schoolId,
          // What was SEEN, and how much there was — a read of a day's movements
          // of minors is audited for the size of the disclosure, not just that
          // one happened.
          metadata: { rows: rows.length, total, purpose: opts.purpose ?? null, page },
        },
        tx,
      );
      return {
        items: await this.decorate(tx, rows),
        total,
        shown: rows.length,
        page,
        pageSize: SCAN_HISTORY_CAP,
        counts,
        // A FLOOR, not a roll call: a pupil who never scanned out still counts
        // as on site, and one who scanned out twice cannot push it below zero.
        onSite: Math.max(0, counts.CHECK_IN - counts.CHECK_OUT),
      };
    });
  }

  /** Names for the two people on each row, in ONE lookup rather than per row. */
  private async decorate(
    tx: TenantTx,
    rows: Array<{
      id: string;
      memberId: string;
      scannedById: string;
      purpose: string;
      note: string | null;
      createdAt: Date;
    }>,
  ): Promise<ScanEventDto[]> {
    if (rows.length === 0) return [];
    const ids = [...new Set(rows.flatMap((r) => [r.memberId, r.scannedById]))];
    const people = (await tx.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    })) as Array<{ id: string; name: string }>;
    const nameOf = new Map(people.map((u) => [u.id, u.name]));
    return rows.map((r) => ({
      id: r.id,
      memberId: r.memberId,
      memberName: nameOf.get(r.memberId) ?? "Unknown",
      scannedById: r.scannedById,
      scannedByName: nameOf.get(r.scannedById) ?? "Unknown",
      purpose: (isScanPurpose(r.purpose)
        ? r.purpose
        : "CHECK_IN") as ScanPurpose,
      note: r.note,
      at: r.createdAt,
    }));
  }
}
