/**
 * The attendance calendar against a real Postgres, under RLS, as the app role.
 *
 * March 2026 at one school (Nigeria's default week, Monday to Friday):
 *   - the term runs to Friday 27 March, so Monday 30 is OUTSIDE TERM;
 *   - Friday 20 March is a holiday;
 *   - class C1 (form teacher T) has pupil A all month and pupil B from Monday 16;
 *   - registers taken on 2 (A present), 3 (A late, seen at 08:12) and 16 (A
 *     absent, B present); none on any other school day;
 *   - class C2 has nobody on its roll.
 * School days in March inside the term, less the holiday: 19.
 */
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { AttendanceCalendarService } from "../../src/attendance/attendance-calendar.service";
import { AttendanceService } from "../../src/attendance/attendance.service";
import { SchoolRegionService } from "../../src/foundation/school-region.service";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import type { Principal } from "../../src/integrity/integrity.foundation";
import { StaffCalendarService } from "../../src/hr/staff-calendar.service";

const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = ADMIN_URL && process.env.TEST_DATABASE_URL ? describe : describe.skip;

d("the attendance calendar (real DB)", () => {
  let admin: Pool;
  let svc: AttendanceCalendarService;
  let staffSvc: StaffCalendarService;
  const S = randomUUID();
  const T = randomUUID(), O = randomUUID(), P = randomUUID(), A = randomUUID(), B = randomUUID();
  const C1 = randomUUID(), C2 = randomUUID(), SESS = randomUUID(), TERM = randomUUID();
  const who = (userId: string, roles: string[]): Principal => ({ schoolId: S, userId, roles, permissions: ["attendance.read"] });

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    const q = (sql: string, v: unknown[]) => admin.query(sql, v);
    await q(`INSERT INTO school (id,name,slug,"updatedAt") VALUES ($1,'Calendar school',$2,now())`, [S, `cal-${S}`]);
    for (const [id, name] of [[T, "Teacher T"], [O, "Other O"], [P, "Principal P"], [A, "Ada Pupil"], [B, "Bola Pupil"]]) {
      await q(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [id, S, `${id}@cal.test`, name]);
    }
    // A and B are PUPILS — the student role, as every pupil holds it.
    const studentRole = (await q(`SELECT id FROM role WHERE name = 'student'`, [])).rows[0].id as string;
    for (const id of [A, B]) {
      await q(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, id, studentRole]);
    }
    await q(`INSERT INTO academic_session (id,"schoolId",name,"updatedAt") VALUES ($1,$2,'2025/2026',now())`, [SESS, S]);
    await q(
      `INSERT INTO term (id,"schoolId","sessionId",name,sequence,"startDate","endDate","updatedAt") VALUES ($1,$2,$3,'Second Term',2,'2026-01-12','2026-03-27',now())`,
      [TERM, S, SESS],
    );
    await q(
      `INSERT INTO school_holiday (id,"schoolId",name,"startDate","endDate","createdById","updatedAt") VALUES ($1,$2,'Founders Day','2026-03-20','2026-03-20',$3,now())`,
      [randomUUID(), S, P],
    );
    await q(`INSERT INTO class (id,"schoolId",name,"supervisorId","updatedAt") VALUES ($1,$2,'JSS1 A',$3,now()),($4,$2,'JSS1 B',NULL,now())`, [C1, S, T, C2]);
    await q(`INSERT INTO enrollment (id,"schoolId","classId","studentId","enrolledAt") VALUES ($1,$2,$3,$4,'2026-01-05'),($5,$2,$3,$6,'2026-03-16')`, [
      randomUUID(), S, C1, A, randomUUID(), B,
    ]);
    const register = async (date: string, marks: Array<[string, string, string | null]>) => {
      const sid = randomUUID();
      await q(`INSERT INTO attendance_session (id,"schoolId","classId",date,"takenById","updatedAt") VALUES ($1,$2,$3,$4,$5,now())`, [sid, S, C1, date, T]);
      for (const [student, status, arrived] of marks) {
        await q(
          `INSERT INTO attendance_record (id,"schoolId","sessionId","studentId",status,"arrivedAt",date,"updatedAt") VALUES ($1,$2,$3,$4,$5::"AttendanceStatus",$6,$7,now())`,
          [randomUUID(), S, sid, student, status, arrived, date],
        );
      }
    };
    // Teacher T started on Monday 9 March; the evening close wrote ABSENT and
    // ON_LEAVE where it should; Friday 13 has no row at all (the close did not run).
    await q(`INSERT INTO employee (id,"schoolId","userId","jobTitle","startDate","updatedAt") VALUES ($1,$2,$3,'Teacher','2026-03-09',now())`, [randomUUID(), S, T]);
    for (const [date, status, inAt] of [
      ["2026-03-09", "PRESENT", "2026-03-09T06:55:00Z"],
      ["2026-03-10", "LATE", "2026-03-10T07:40:00Z"],
      ["2026-03-11", "ABSENT", null],
      ["2026-03-12", "ON_LEAVE", null],
    ] as const) {
      await q(
        `INSERT INTO staff_attendance (id,"schoolId","userId",date,status,source,"markedById","clockInAt","updatedAt") VALUES ($1,$2,$3,$4,$5,'SELF_KIOSK',$3,$6,now())`,
        [randomUUID(), S, T, date, status, inAt],
      );
    }
    await register("2026-03-02", [[A, "PRESENT", null]]);
    await register("2026-03-03", [[A, "LATE", "2026-03-03T07:12:00Z"]]);
    await register("2026-03-16", [[A, "ABSENT", null], [B, "PRESENT", null]]);

    const tenant = new PrismaTenantService();
    const region = new SchoolRegionService(tenant as never);
    // The calendar uses only its scope checks; the rest is never touched here.
    const attendance = new AttendanceService(tenant as never, {} as never, {} as never, {} as never, region, { onFinalized: () => undefined, onCommitted: () => undefined } as never);
    svc = new AttendanceCalendarService(tenant as never, attendance, region);
    staffSvc = new StaffCalendarService(tenant as never, region);
  });

  afterAll(async () => {
    for (const t of ["user_role", "staff_attendance", "employee", "attendance_record", "attendance_session", "enrollment", "school_holiday", "term", "academic_session", "class", "audit_log"]) {
      await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [S]);
    }
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM school WHERE id = $1`, [S]);
    await admin.end();
    await prisma.$disconnect();
  });

  const at = (days: Array<{ date: string; state: string }>, date: string) => days.find((x) => x.date === date)?.state;

  it("a pupil's month: present, late (with the time seen), absent, grey where nobody recorded, and the days that were not school", async () => {
    const cal = await svc.pupilMonth(who(T, ["teacher"]), A, "2026-03");
    expect(at(cal.days, "2026-03-02")).toBe("PRESENT");
    expect(at(cal.days, "2026-03-03")).toBe("LATE");
    expect(cal.days.find((x) => x.date === "2026-03-03")?.arrivedAt?.toISOString()).toBe("2026-03-03T07:12:00.000Z");
    expect(cal.days.find((x) => x.date === "2026-03-03")?.markedBy).toBe("Teacher T");
    expect(at(cal.days, "2026-03-16")).toBe("ABSENT");
    expect(at(cal.days, "2026-03-04")).toBe("NOT_RECORDED");
    expect(at(cal.days, "2026-03-07")).toBe("NO_SCHOOL"); // Saturday
    expect(cal.days.find((x) => x.date === "2026-03-20")).toMatchObject({ state: "NO_SCHOOL", noSchoolReason: "Holiday — Founders Day" });
    expect(cal.days.find((x) => x.date === "2026-03-30")).toMatchObject({ state: "NO_SCHOOL", noSchoolReason: "Outside term" });
    expect(cal.totals).toMatchObject({ schoolDays: 19, present: 1, late: 1, absent: 1, notRecorded: 16 });
    // 2 attended of 3 RECORDED; the 16 grey days are not absences.
    expect(cal.totals.attendancePct).toBe(66.7);
  });

  it("a pupil who joined mid-month is not counted before they joined", async () => {
    const cal = await svc.pupilMonth(who(P, ["principal"]), B, "2026-03");
    expect(at(cal.days, "2026-03-13")).toBe("NOT_ON_ROLL");
    expect(at(cal.days, "2026-03-16")).toBe("PRESENT");
    expect(cal.totals).toMatchObject({ schoolDays: 9, present: 1, notRecorded: 8 });
  });

  it("the class grid: a row per pupil, and a register nobody took shows in its column", async () => {
    const g = await svc.classMonth(who(T, ["teacher"]), C1, "2026-03");
    expect(g.rows.map((r) => r.name)).toEqual(["Ada Pupil", "Bola Pupil"]);
    const col = (date: string) => g.columns.find((c) => c.date === date)!;
    expect(col("2026-03-16")).toMatchObject({ taken: true, takenBy: "Teacher T", present: 1, absent: 1 });
    expect(col("2026-03-17")).toMatchObject({ kind: "SCHOOL", taken: false, notRecorded: 2 });
    expect(col("2026-03-20")).toMatchObject({ kind: "HOLIDAY", taken: false });
  });

  it("the school board: missed registers counted per class, and an empty class owes none", async () => {
    const b = await svc.schoolMonth(who(P, ["principal"]), "2026-03");
    const c1 = b.rows.find((r) => r.classId === C1)!;
    const c2 = b.rows.find((r) => r.classId === C2)!;
    expect(c1).toMatchObject({ taken: 3, missed: 16, teacher: "Teacher T" });
    expect(c2).toMatchObject({ taken: 0, missed: 0 });
    expect(b.missed).toBe(16);
  });

  it("scope is the register's: another teacher cannot see the pupil or the class, and only leadership sees the school board", async () => {
    await expect(svc.pupilMonth(who(O, ["teacher"]), A, "2026-03")).rejects.toThrow(/not found/i);
    await expect(svc.classMonth(who(O, ["teacher"]), C1, "2026-03")).rejects.toThrow(/not found/i);
    await expect(svc.schoolMonth(who(T, ["teacher"]), "2026-03")).rejects.toThrow(/school leadership/);
  });

  it("a malformed month is refused", async () => {
    await expect(svc.pupilMonth(who(P, ["principal"]), A, "2026-3")).rejects.toThrow(/YYYY-MM/);
  });

  it("a member of staff's month: clock-in times, leave in blue, a day the close missed is grey, and before they started is not counted", async () => {
    const cal = await staffSvc.staffMonth(who(P, ["principal"]), T, "2026-03");
    expect(cal.subject).toMatchObject({ name: "Teacher T", kind: "STAFF" });
    expect(at(cal.days, "2026-03-02")).toBe("NOT_ON_ROLL");
    expect(cal.days.find((x) => x.date === "2026-03-09")).toMatchObject({ state: "PRESENT" });
    expect(cal.days.find((x) => x.date === "2026-03-10")?.arrivedAt?.toISOString()).toBe("2026-03-10T07:40:00.000Z");
    expect(at(cal.days, "2026-03-10")).toBe("LATE");
    expect(at(cal.days, "2026-03-11")).toBe("ABSENT");
    expect(at(cal.days, "2026-03-12")).toBe("ON_LEAVE");
    expect(at(cal.days, "2026-03-13")).toBe("NOT_RECORDED");
    expect(cal.resumption.time).toBe("08:00"); // nothing set: the platform default
  });

  it("a pupil's id is not a staff record", async () => {
    await expect(staffSvc.staffMonth(who(P, ["principal"]), A, "2026-03")).rejects.toThrow(/Staff member not found/);
  });
});
