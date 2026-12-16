/**
 * Offline work against REAL Postgres. The unit specs drive these paths through
 * doubles, and a double never runs SQL: the scan desk's directory shipped with
 * two wrong column names (`student_profile."userId"`, `enrollment."createdAt"`)
 * and every unit test passed. Measured on the local stack: a 500. So the query,
 * and the replay guard's table under its RLS, are exercised here for real.
 */
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { lastValueFrom, of } from "rxjs";
import { prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { MemberScanService } from "../../src/certificate/member-scan.service";
import { ConflictException } from "@nestjs/common";
import { throwError } from "rxjs";
import { IdempotencyInterceptor } from "../../src/common/idempotency.interceptor";
import { OfflineSyncService } from "../../src/admin/offline-sync.service";
import { ensureRoles } from "../support/ensure-roles";
import { ensureSystemActor } from "../support/system-actor";

jest.setTimeout(120_000);
const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("offline work (real Postgres)", () => {
  let admin: Pool;
  const S = randomUUID();
  const OTHER = randomUUID();
  const [DESK, PUPIL, LEAVER, FOREIGN] = Array.from({ length: 4 }, () => randomUUID());
  const [OLD_CLASS, NOW_CLASS] = [randomUUID(), randomUUID()];
  const tenant = new PrismaTenantService() as never;

  const user = (id: string, school: string, name: string, status = "ACTIVE") =>
    admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash",status,"updatedAt") VALUES ($1,$2,$3,$4,'x',$5,now())`, [id, school, `${id}@off.test`, name, status]);

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    await ensureSystemActor(admin);
    for (const [id, slug] of [[S, "off-" + S.slice(0, 8)], [OTHER, "off-" + OTHER.slice(0, 8)]]) {
      await admin.query(`INSERT INTO school (id,name,slug,status,"updatedAt") VALUES ($1,'Offline',$2,'ACTIVE',now())`, [id, slug]);
    }
    await user(DESK, S, "Gate Desk");
    await user(PUPIL, S, "Ada Pupil");
    await user(LEAVER, S, "Gone Pupil", "EXITED");
    await user(FOREIGN, OTHER, "Elsewhere Pupil");
    const roles = await ensureRoles(admin, ["student", "teacher"]);
    for (const [u, sc, r] of [[DESK, S, "teacher"], [PUPIL, S, "student"], [LEAVER, S, "student"], [FOREIGN, OTHER, "student"]] as const) {
      await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), sc, u, roles.get(r)]);
    }
    await admin.query(`INSERT INTO student_profile (id,"schoolId","studentId","admissionNumber","updatedAt") VALUES ($1,$2,$3,'ADM-77',now())`, [randomUUID(), S, PUPIL]);
    for (const [id, name] of [[OLD_CLASS, "JSS1 A"], [NOW_CLASS, "JSS2 A"]]) {
      await admin.query(`INSERT INTO class (id,"schoolId",name,"updatedAt") VALUES ($1,$2,$3,now())`, [id, S, name]);
    }
    // Last year's class CLOSED, this year's ACTIVE — the desk must show this year's.
    await admin.query(`INSERT INTO enrollment (id,"schoolId","classId","studentId",status,"enrolledAt") VALUES ($1,$2,$3,$4,'PROMOTED',now() - interval '1 year')`, [randomUUID(), S, OLD_CLASS, PUPIL]);
    await admin.query(`INSERT INTO enrollment (id,"schoolId","classId","studentId",status) VALUES ($1,$2,$3,$4,'ACTIVE')`, [randomUUID(), S, NOW_CLASS, PUPIL]);
  });

  afterAll(async () => {
    for (const t of ["offline_submission", "audit_log", "enrollment", "student_profile", "class", "user_role"]) {
      await admin.query(`DELETE FROM ${t} WHERE "schoolId" = ANY($1::uuid[])`, [[S, OTHER]]);
    }
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = ANY($1::uuid[])`, [[S, OTHER]]);
    await admin.query(`DELETE FROM school WHERE id = ANY($1::uuid[])`, [[S, OTHER]]);
    await admin.end();
    await prisma.$disconnect();
  });

  it("the scan desk's offline list: this school's ACTIVE members, with this year's class — and nobody else's", async () => {
    const svc = new MemberScanService(tenant, new AuditLogService(), {} as never);
    const out = await svc.directory({ schoolId: S, userId: DESK, roles: ["teacher"], permissions: ["member.scan"] } as never);
    const byName = new Map(out.members.map((m) => [m[1], m]));
    expect(out.members).toHaveLength(2); // the desk and the pupil; not the leaver, not the other school
    const pupil = byName.get("Ada Pupil")!;
    expect(pupil[2]).toBe("student");
    expect(pupil[3]).toBe("ADM-77");
    expect(out.classes[pupil[4]]).toBe("JSS2 A");
    expect(byName.get("Gate Desk")![4]).toBe(-1);
    expect(byName.has("Gone Pupil")).toBe(false);
    expect(byName.has("Elsewhere Pupil")).toBe(false);
  });

  it("the replay guard's table: one claim per person per key under RLS, and a resend gets the first answer", async () => {
    const guard = new IdempotencyInterceptor(tenant);
    const ctx = () => {
      const res = { statusCode: 201, status(n: number) { this.statusCode = n; return this; } };
      const req = { headers: { "idempotency-key": "real-pg-0001" }, principal: { schoolId: S, userId: DESK }, method: "POST", route: { path: "/members/scan/:code" } };
      return { switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }) } as never;
    };
    let runs = 0;
    const handler = { handle: () => { runs++; return of({ recorded: true, run: runs }); } };
    const first = await lastValueFrom(guard.intercept(ctx(), handler));
    const second = await lastValueFrom(guard.intercept(ctx(), handler));
    expect(runs).toBe(1);
    expect(second).toEqual(first);
    const rows = (await admin.query(`SELECT status, "schoolId" FROM offline_submission WHERE "userId" = $1`, [DESK])).rows;
    expect(rows).toEqual([{ status: "DONE", schoolId: S }]);
  });

  it("the admin offline-sync report: what arrived, what was refused and why, who sent it — this school only", async () => {
    const guard = new IdempotencyInterceptor(tenant);
    const recordedAt = Date.now() - 3 * 60 * 60 * 1000; // done three hours ago, offline
    const send = (key: string, path: string, by: string, handler: { handle: () => unknown }) => {
      const res = { statusCode: 201, status(n: number) { this.statusCode = n; return this; } };
      const req = {
        headers: { "idempotency-key": key, "x-offline-recorded-at": String(recordedAt), "x-offline-label": encodeURIComponent("Register — JSS 2A, 15 Dec") },
        principal: { schoolId: S, userId: by }, method: "POST", route: { path },
      };
      const ctx = { switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }) } as never;
      return lastValueFrom(guard.intercept(ctx, handler as never)).catch((e: unknown) => e);
    };
    await send("report-ok-0001", "/classes/:classId/attendance", PUPIL, { handle: () => of({ saved: true }) });
    await send("report-no-0001", "/term-results", PUPIL, {
      handle: () => throwError(() => new ConflictException("Test score changed on the server since this was entered (was 12, now 15).")),
    });
    // A claim that never finished, and one in ANOTHER school that must not show.
    await admin.query(`INSERT INTO offline_submission (id,"schoolId","userId",key,route,status,"createdAt","updatedAt") VALUES ($1,$2,$3,'report-stuck-01','POST /members/scan/:code','PENDING',now() - interval '20 minutes',now())`, [randomUUID(), S, DESK]);
    await admin.query(`INSERT INTO offline_submission (id,"schoolId","userId",key,route,status,"httpStatus","updatedAt") VALUES ($1,$2,$3,'report-other-01','POST /term-results','DONE',409,now())`, [randomUUID(), OTHER, FOREIGN]);

    const svc = new OfflineSyncService(tenant, new AuditLogService());
    const me = { schoolId: S, userId: DESK, roles: ["principal"], permissions: ["offline.sync.read"] } as never;
    const all = await svc.report(me, { view: "all", page: 1 });
    // The earlier test left one DONE scan by the desk; plus the three above in THIS school.
    expect(all.summary).toMatchObject({ sent: 4, accepted: 2, refused: 1, stuck: 1, people: 2 });
    expect(all.total).toBe(4);
    expect(all.rows.map((r) => r.userName)).not.toContain("Elsewhere Pupil");

    const refused = await svc.report(me, { view: "refused", page: 1 });
    expect(refused.total).toBe(1);
    const [r] = refused.rows;
    expect(r).toMatchObject({ kind: "Marks", outcome: "REFUSED", userName: "Ada Pupil", label: "Register — JSS 2A, 15 Dec" });
    expect(r.reason).toContain("was 12, now 15");
    expect(r.delayMinutes).toBeGreaterThanOrEqual(179);
    expect(refused.summary.sent).toBe(4); // the summary never narrows with the view

    const ada = await svc.report(me, { view: "all", userId: PUPIL, page: 1 });
    expect(ada.total).toBe(2);
    expect(ada.people.find((x) => x.userId === PUPIL)).toMatchObject({ sent: 2, refused: 1 });

    const processing = await svc.report(me, { view: "processing", page: 1 });
    expect(processing.rows.map((x) => x.outcome)).toEqual(["PROCESSING"]);

    const audited = (await admin.query(`SELECT count(*)::int AS n FROM audit_log WHERE "schoolId" = $1 AND action = 'offline_sync.report.read'`, [S])).rows[0].n;
    expect(audited).toBe(4);
  });
});
