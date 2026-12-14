// =============================================================================
// Fee schedules end to end — the real workflow engine on a real Postgres
// =============================================================================
// Finance stage 2 (docs/plans/INVOICE-PAYMENT-EXTENSION.md). Drives the whole
// path: draft → preview → submit → a DIFFERENT fee approver → publish →
// generated invoices, numbered by the school's own sequence — and the four
// properties the stage exists for:
//   1. the approver approves what they SAW (a change after submission refuses),
//   2. a submitted schedule is frozen AT THE DATABASE, not only in the service,
//   3. duplicate generation is IMPOSSIBLE (re-run, and a raw insert, both fail),
//   4. a new version bills only who the old one did not (or whose bill was
//      cancelled), never twice.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "fee-schedules-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { schoolToday } from "@sms/types";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { WorkflowService } from "../../src/workflow/workflow.service";
import { WorkflowHooksService } from "../../src/workflow/workflow-hooks.service";
import { FeeScheduleService } from "../../src/fees/fee-schedule.service";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("fee schedules: approve, publish, generate (real Postgres)", () => {
  let admin: Pool;
  let app: Pool;
  let svc: FeeScheduleService;
  let workflow: WorkflowService;
  const S = randomUUID();
  const MAKER = randomUUID();
  const CHECKER = randomUUID();
  const PARENT = randomUUID();
  const P1 = randomUUID();
  const P2 = randomUUID();
  const P3 = randomUUID();
  const CLASS = randomUUID();
  const SESSION = randomUUID();
  const TERM = randomUUID();
  const APPROVER_ROLE = randomUUID();
  let studentRoleId: string;
  let categoryId: string;
  const notifications = {
    enqueueMany: jest.fn(async () => ({ created: 0, failed: 0 })),
    // One message PER FAMILY now, naming their billed children (fees/bill-facts.ts).
    enqueueEach: jest.fn(async () => ({ created: 0, failed: 0 })),
    notifyPermissionHolders: jest.fn(async () => 0),
    enqueue: jest.fn(),
  };
  const maker = { schoolId: S, userId: MAKER, roles: ["accountant"], permissions: ["fee.read", "fee.manage", "fee.schedule.write", "workflow.create", "workflow.read"] };
  const checker = { schoolId: S, userId: CHECKER, roles: ["bursar"], permissions: ["fee.read", "fee.approve", "fee.schedule.write", "workflow.read", "workflow.create"] };
  const parent = { schoolId: S, userId: PARENT, roles: ["parent"], permissions: ["fee.read"] };
  const year = schoolToday("Africa/Lagos").getUTCFullYear();

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    app = new Pool({ connectionString: APP_URL });
    await admin.query(`INSERT INTO school (id,name,slug,status,currency,"updatedAt") VALUES ($1,'FS',$2,'ACTIVE','NGN',now())`, [S, "fs-" + S.slice(0, 8)]);
    for (const [u, n] of [[MAKER, "Maker"], [CHECKER, "Checker"], [PARENT, "Parent"], [P1, "Ada"], [P2, "Bola"], [P3, "Chidi"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, S, `${u}@fs.test`, n]);
    }
    studentRoleId = (
      (await admin.query(`INSERT INTO role (id,name) VALUES (gen_random_uuid(),'student') ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name RETURNING id`)).rows[0] as { id: string }
    ).id;
    for (const u of [P1, P2, P3]) await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, u, studentRoleId]);
    const perm = await admin.query(`INSERT INTO permission (id,key) VALUES (gen_random_uuid(),'fee.approve') ON CONFLICT (key) DO UPDATE SET key=EXCLUDED.key RETURNING id`);
    await admin.query(`INSERT INTO role (id,name) VALUES ($1,$2)`, [APPROVER_ROLE, "fs-approver-" + APPROVER_ROLE.slice(0, 8)]);
    await admin.query(`INSERT INTO role_permission ("roleId","permissionId") VALUES ($1,$2)`, [APPROVER_ROLE, (perm.rows[0] as { id: string }).id]);
    await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, CHECKER, APPROVER_ROLE]);
    await admin.query(`INSERT INTO parent_child (id,"schoolId","parentId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, PARENT, P1]);
    await admin.query(`INSERT INTO class (id,"schoolId",name,level,"updatedAt") VALUES ($1,$2,'JSS 1A',7,now())`, [CLASS, S]);
    for (const u of [P1, P2]) await admin.query(`INSERT INTO enrollment (id,"schoolId","classId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, CLASS, u]);
    await admin.query(`INSERT INTO academic_session (id,"schoolId",name,"startDate","updatedAt") VALUES ($1,$2,'2026/2027','2026-09-01',now())`, [SESSION, S]);
    await admin.query(`INSERT INTO term (id,"schoolId","sessionId",name,sequence,"updatedAt") VALUES ($1,$2,$3,'First Term',1,now())`, [TERM, S, SESSION]);

    const tenant = new PrismaTenantService() as never;
    const audit = new AuditLogService();
    const hooks = new WorkflowHooksService();
    const storage = { download: async () => null, presignUpload: async () => ({ url: "" }), presignDownload: async () => ({ url: "" }), delete: async () => undefined };
    workflow = new WorkflowService(tenant, hooks, notifications as never, storage as never, audit);
    svc = new FeeScheduleService(tenant, audit, workflow, hooks, notifications as never, { forSchool: async () => ({ currency: "NGN" }) } as never);
    categoryId = (await svc.createCategory(maker as never, { code: "tuition", name: "Tuition" })).id;
  });

  afterAll(async () => {
    const q = (sql: string) => admin.query(sql, [S]);
    await q(`DELETE FROM notification WHERE "schoolId" = $1`);
    await q(`DELETE FROM audit_log WHERE "schoolId" = $1`);
    await q(`DELETE FROM invoice_line_item WHERE "schoolId" = $1`);
    await q(`DELETE FROM invoice WHERE "schoolId" = $1`);
    await q(`DELETE FROM document_sequence WHERE "schoolId" = $1`);
    await q(`DELETE FROM fee_eligibility_rule WHERE "schoolId" = $1`);
    await q(`DELETE FROM fee_schedule_item WHERE "schoolId" = $1`);
    await q(`DELETE FROM fee_generation_run WHERE "schoolId" = $1`);
    await q(`UPDATE fee_schedule SET "supersedesId" = NULL, "approvalRequestId" = NULL WHERE "schoolId" = $1`);
    await q(`DELETE FROM fee_schedule WHERE "schoolId" = $1 AND id <> "lineageId"`);
    await q(`DELETE FROM fee_schedule WHERE "schoolId" = $1`);
    await q(`DELETE FROM fee_category WHERE "schoolId" = $1`);
    await q(`DELETE FROM workflow_audit_log WHERE "schoolId" = $1`);
    await q(`DELETE FROM workflow_request WHERE "schoolId" = $1`);
    await q(`DELETE FROM enrollment WHERE "schoolId" = $1`);
    await q(`DELETE FROM class WHERE "schoolId" = $1`);
    await q(`DELETE FROM term WHERE "schoolId" = $1`);
    await q(`DELETE FROM academic_session WHERE "schoolId" = $1`);
    await q(`DELETE FROM parent_child WHERE "schoolId" = $1`);
    await q(`DELETE FROM user_role WHERE "schoolId" = $1`);
    await admin.query(`DELETE FROM role_permission WHERE "roleId" = $1`, [APPROVER_ROLE]);
    await admin.query(`DELETE FROM role WHERE id = $1`, [APPROVER_ROLE]);
    await q(`DELETE FROM "user" WHERE "schoolId" = $1`);
    await q(`DELETE FROM school WHERE id = $1`);
    await app.end();
    await admin.end();
    await prisma.$disconnect();
  });

  /** A write AS THE APP ROLE inside this school — what RLS actually allows. */
  const asApp = async (sql: string, params: unknown[]) => {
    const c = await app.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SELECT set_config('app.current_school_id', $1, true)`, [S]);
      const r = await c.query(sql, params);
      await c.query("COMMIT");
      return r.rowCount;
    } finally {
      c.release();
    }
  };

  let v1: string;
  let busItem: string;

  it("a draft previews what it would bill — from live records, by the one rule", async () => {
    let s = await svc.createSchedule(maker as never, { name: "First term fees", sessionId: SESSION, termId: TERM, dueDate: "2026-09-30" });
    v1 = s.id;
    expect(s.status).toBe("DRAFT");
    expect(s.can.submit).toBe(false); // no items yet
    expect(s.problems.join(" ")).toMatch(/at least one item/);
    s = await svc.addItem(maker as never, v1, { categoryId, name: "Tuition", amountMinor: 5_000_000 });
    s = await svc.addItem(maker as never, v1, { categoryId, name: "School bus", amountMinor: 1_000_000, mandatory: false });
    busItem = s.items.find((i) => i.name === "School bus")!.id;
    expect(s.problems.join(" ")).toMatch(/optional, so say who takes it/);
    s = await svc.addRule(maker as never, v1, { scheduleItemId: busItem, kind: "STUDENT", value: P2 });
    expect(s.problems).toEqual([]);

    const pv = await svc.preview(maker as never, v1);
    expect(pv).toMatchObject({ onRoll: 3, inScope: 3, toBill: 3, alreadyBilled: 0, totalMinor: 16_000_000 });
    expect(pv.perItem.find((i) => i.name === "School bus")).toMatchObject({ pupils: 1, totalMinor: 1_000_000 });
  });

  it("a parent holding fee.read cannot see the school's schedules (404, not 403)", async () => {
    await expect(svc.getSchedule(parent as never, v1)).rejects.toMatchObject({ status: 404 });
    await expect(svc.listSchedules(parent as never, {})).rejects.toMatchObject({ status: 404 });
  });

  it("submitted: frozen at the database; the maker cannot approve; a different fee approver can", async () => {
    let s = await svc.submit(maker as never, v1);
    expect(s.status).toBe("UNDER_REVIEW");
    // RLS (116), not only the service: the app role cannot touch a submitted
    // schedule's items or rules.
    expect(await asApp(`UPDATE fee_schedule_item SET "amountMinor" = 1 WHERE "scheduleId" = $1`, [v1])).toBe(0);
    expect(await asApp(`DELETE FROM fee_eligibility_rule WHERE "scheduleId" = $1`, [v1])).toBe(0);
    await expect(svc.addItem(maker as never, v1, { categoryId, name: "Sneaky", amountMinor: 1 })).rejects.toMatchObject({ status: 400 });

    await expect(workflow.review(maker as never, s.approvalRequestId!, "APPROVE")).rejects.toBeDefined();
    await workflow.review(checker as never, s.approvalRequestId!, "APPROVE");
    s = await svc.getSchedule(maker as never, v1);
    expect(s.status).toBe("APPROVED");
    expect(s.approvedByName).toBe("Checker");
  });

  it("publish bills every eligible pupil, numbered by the school's own sequence", async () => {
    const run = await svc.publish(maker as never, v1, { issue: true });
    expect(run).toMatchObject({ status: "COMPLETED", studentsTotal: 3, created: 3, skipped: 0, failed: 0 });
    const inv = (
      await admin.query(
        `SELECT "studentId", reference, status, "totalMinor", "termId", "academicSessionId" FROM invoice WHERE "scheduleId" = $1 ORDER BY reference`,
        [v1],
      )
    ).rows as Array<{ studentId: string; reference: string; status: string; totalMinor: number; termId: string; academicSessionId: string }>;
    expect(inv.map((i) => i.reference)).toEqual([1, 2, 3].map((n) => `INV-${year}-${String(n).padStart(6, "0")}`));
    expect(inv.every((i) => i.status === "ISSUED" && i.termId === TERM && i.academicSessionId === SESSION)).toBe(true);
    expect(inv.find((i) => i.studentId === P2)!.totalMinor).toBe(6_000_000);
    expect(inv.find((i) => i.studentId === P1)!.totalMinor).toBe(5_000_000);
    const lines = (await admin.query(`SELECT "feeScheduleItemId", refundable FROM invoice_line_item l JOIN invoice i ON i.id = l."invoiceId" WHERE i."scheduleId" = $1`, [v1])).rows;
    expect(lines).toHaveLength(4);
    expect(lines.every((l: { feeScheduleItemId: string | null }) => l.feeScheduleItemId)).toBe(true);
    // Families told once, after the bills exist.
    // One message for this family, naming the pupil and the bill.
    expect(notifications.enqueueEach).toHaveBeenCalledWith(
      expect.anything(),
      [expect.objectContaining({ recipientId: PARENT, type: "INVOICE_ISSUED", body: expect.stringContaining("Pupil: ") })],
    );
  });

  it("generating again bills nobody twice — and the database refuses a duplicate outright", async () => {
    const run = await svc.generate(maker as never, v1, { issue: false });
    expect(run).toMatchObject({ created: 0, skipped: 3 });
    expect(run.skippedDetail.every((x) => /already holds/.test(x.reason))).toBe(true);
    await expect(
      admin.query(
        `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","scheduleId","scheduleLineageId","updatedAt")
         VALUES (gen_random_uuid(),$1,$2,'DUP-1','DRAFT','NGN',1,'2026-09-30',$3,$4,$4,now())`,
        [S, P1, MAKER, v1],
      ),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("the approver approves what they SAW: a change after submission refuses the approval", async () => {
    const v2 = (await svc.newVersion(maker as never, v1)).id;
    let s = await svc.getSchedule(maker as never, v2);
    expect(s).toMatchObject({ status: "DRAFT", version: 2, lineageId: v1, supersedesId: v1 });
    const tuition = s.items.find((i) => i.name === "Tuition")!.id;
    // Positive control for the freeze proven above: the SAME app-role write on
    // a DRAFT lands, so that "0 rows" was the policy and not a missing grant.
    expect(await asApp(`UPDATE fee_schedule_item SET "sortOrder" = 1 WHERE id = $1`, [tuition])).toBe(1);
    await svc.updateItem(maker as never, v2, tuition, { amountMinor: 5_500_000 });
    s = await svc.submit(maker as never, v2);
    // Tampered behind the service's back (as the table owner — RLS would refuse
    // the app role, which the previous test proved).
    await admin.query(`UPDATE fee_schedule_item SET "amountMinor" = 9900000 WHERE id = $1`, [tuition]);
    await expect(workflow.review(checker as never, s.approvalRequestId!, "APPROVE")).rejects.toMatchObject({ status: 409 });
    expect((await svc.getSchedule(maker as never, v2)).status).toBe("UNDER_REVIEW");
    // Put back exactly what was submitted: now it can be approved.
    await admin.query(`UPDATE fee_schedule_item SET "amountMinor" = 5500000 WHERE id = $1`, [tuition]);
    await workflow.review(checker as never, s.approvalRequestId!, "APPROVE");
    expect((await svc.getSchedule(maker as never, v2)).status).toBe("APPROVED");

    // Version 2 bills only a pupil whose v1 bill was CANCELLED — and archives v1.
    await admin.query(`UPDATE invoice SET status = 'CANCELLED' WHERE "scheduleId" = $1 AND "studentId" = $2`, [v1, P3]);
    const run = await svc.publish(maker as never, v2, { issue: false });
    expect(run).toMatchObject({ created: 1, skipped: 2 });
    const p3 = (await admin.query(`SELECT "totalMinor", status FROM invoice WHERE "scheduleId" = $1`, [v2])).rows;
    expect(p3).toEqual([{ totalMinor: 5_500_000, status: "DRAFT" }]);
    expect((await svc.getSchedule(maker as never, v1)).status).toBe("ARCHIVED");
  });

  it("a pupil whose bill from THIS version was cancelled is not re-billed by a re-run", async () => {
    const latest = (await admin.query(`SELECT id FROM fee_schedule WHERE "lineageId" = $1 AND status = 'PUBLISHED'`, [v1])).rows[0] as { id: string };
    await admin.query(`UPDATE invoice SET status = 'CANCELLED' WHERE "scheduleId" = $1`, [latest.id]);
    const run = await svc.generate(maker as never, latest.id, { issue: false });
    expect(run.created).toBe(0);
    expect(run.skippedDetail.find((x) => x.studentId === P3)?.reason).toMatch(/cancelled/);
  });
});
