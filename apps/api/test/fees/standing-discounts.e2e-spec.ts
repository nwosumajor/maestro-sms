// =============================================================================
// Standing discounts and credit notes end to end — real engine, real Postgres
// =============================================================================
// Finance stage 3 (docs/plans/INVOICE-PAYMENT-EXTENSION.md §5.3, D3). Drives:
//   1. a discount rests on the school's own records — a sibling discount needs
//      a shared guardian, a staff-child one a guardian on the staff;
//   2. it is maker-checker — the requester cannot approve it, a different fee
//      approver can, and the same discount cannot be live twice (the database
//      refuses even when the service is bypassed);
//   3. publishing a schedule prices it by the ONE rule, as its own negative
//      line linked to the discount, and a bill a waiver takes to zero is PAID;
//   4. the ways out — a sent-back request can be withdrawn, an active one
//      ended — and a closed discount is frozen at the database;
//   5. an approved adjustment IS a credit note, numbered from its own sequence.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "standing-discounts-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { schoolToday } from "@sms/types";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { WorkflowService } from "../../src/workflow/workflow.service";
import { WorkflowHooksService } from "../../src/workflow/workflow-hooks.service";
import { FeeScheduleService } from "../../src/fees/fee-schedule.service";
import { FeeDiscountService } from "../../src/fees/fee-discount.service";
import { FeeOpsService } from "../../src/fees/fee-ops.service";
import { FeesService } from "../../src/fees/fees.service";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("standing discounts + credit notes (real Postgres)", () => {
  let admin: Pool;
  let app: Pool;
  let schedules: FeeScheduleService;
  let discounts: FeeDiscountService;
  let ops: FeeOpsService;
  let fees: FeesService;
  let workflow: WorkflowService;
  const S = randomUUID();
  const MAKER = randomUUID();
  const CHECKER = randomUUID();
  const PARENT = randomUUID();
  const OTHER_PARENT = randomUUID();
  const STAFFER = randomUUID();
  const P1 = randomUUID(); // Ada — sibling of Bola
  const P2 = randomUUID(); // Bola
  const P3 = randomUUID(); // Chidi — child of a teacher
  const P4 = randomUUID(); // Dayo — no guardian on record
  const SESSION = randomUUID();
  const TERM = randomUUID();
  const APPROVER_ROLE = randomUUID();
  let tuitionCat: string;
  let boardingCat: string;
  const notifications = {
    enqueueMany: jest.fn(async () => ({ created: 0, failed: 0 })),
    notifyPermissionHolders: jest.fn(async () => 0),
    enqueue: jest.fn(async () => ({})),
  };
  const maker = { schoolId: S, userId: MAKER, roles: ["accountant"], permissions: ["fee.read", "fee.manage", "fee.schedule.write", "workflow.create", "workflow.read"] };
  const checker = { schoolId: S, userId: CHECKER, roles: ["bursar"], permissions: ["fee.read", "fee.manage", "fee.approve", "fee.schedule.write", "workflow.read", "workflow.create"] };
  const parent = { schoolId: S, userId: PARENT, roles: ["parent"], permissions: ["fee.read"] };
  const otherParent = { schoolId: S, userId: OTHER_PARENT, roles: ["parent"], permissions: ["fee.read"] };
  const year = schoolToday("Africa/Lagos").getUTCFullYear();

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    app = new Pool({ connectionString: APP_URL });
    await admin.query(`INSERT INTO school (id,name,slug,status,currency,"updatedAt") VALUES ($1,'SD',$2,'ACTIVE','NGN',now())`, [S, "sd-" + S.slice(0, 8)]);
    for (const [u, n] of [
      [MAKER, "Maker"], [CHECKER, "Checker"], [PARENT, "Mrs Obi"], [OTHER_PARENT, "Mr Eze"], [STAFFER, "Mr Okon"],
      [P1, "Ada"], [P2, "Bola"], [P3, "Chidi"], [P4, "Dayo"],
    ]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, S, `${u}@sd.test`, n]);
    }
    const role = async (name: string) =>
      ((await admin.query(`INSERT INTO role (id,name) VALUES (gen_random_uuid(),$1) ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name RETURNING id`, [name])).rows[0] as { id: string }).id;
    const studentRole = await role("student");
    const teacherRole = await role("teacher");
    const parentRole = await role("parent");
    for (const u of [P1, P2, P3, P4]) await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, u, studentRole]);
    for (const u of [PARENT, OTHER_PARENT]) await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, u, parentRole]);
    await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, STAFFER, teacherRole]);
    const perm = await admin.query(`INSERT INTO permission (id,key) VALUES (gen_random_uuid(),'fee.approve') ON CONFLICT (key) DO UPDATE SET key=EXCLUDED.key RETURNING id`);
    await admin.query(`INSERT INTO role (id,name) VALUES ($1,$2)`, [APPROVER_ROLE, "sd-approver-" + APPROVER_ROLE.slice(0, 8)]);
    await admin.query(`INSERT INTO role_permission ("roleId","permissionId") VALUES ($1,$2)`, [APPROVER_ROLE, (perm.rows[0] as { id: string }).id]);
    await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, CHECKER, APPROVER_ROLE]);
    for (const [g, c] of [[PARENT, P1], [PARENT, P2], [STAFFER, P3], [OTHER_PARENT, P3]]) {
      await admin.query(`INSERT INTO parent_child (id,"schoolId","parentId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, g, c]);
    }
    await admin.query(`INSERT INTO academic_session (id,"schoolId",name,"startDate","updatedAt") VALUES ($1,$2,'2026/2027','2026-09-01',now())`, [SESSION, S]);
    await admin.query(`INSERT INTO term (id,"schoolId","sessionId",name,sequence,"updatedAt") VALUES ($1,$2,$3,'First Term',1,now())`, [TERM, S, SESSION]);

    const tenant = new PrismaTenantService() as never;
    const audit = new AuditLogService();
    const hooks = new WorkflowHooksService();
    const storage = { download: async () => null, presignUpload: async () => ({ url: "" }), presignDownload: async () => ({ url: "" }), delete: async () => undefined };
    const region = { forSchool: async () => ({ currency: "NGN", timezone: "Africa/Lagos" }) } as never;
    workflow = new WorkflowService(tenant, hooks, notifications as never, storage as never, audit);
    schedules = new FeeScheduleService(tenant, audit, workflow, hooks, notifications as never, region);
    discounts = new FeeDiscountService(tenant, audit, workflow, hooks, notifications as never, region);
    fees = new FeesService(tenant, audit, notifications as never, { isConfigured: () => false } as never, region);
    ops = new FeeOpsService(tenant, audit, notifications as never, { client: null } as never, fees);
    tuitionCat = (await schedules.createCategory(maker as never, { code: "tuition", name: "Tuition" })).id;
    boardingCat = (await schedules.createCategory(maker as never, { code: "boarding", name: "Boarding" })).id;
  });

  afterAll(async () => {
    const q = (sql: string) => admin.query(sql, [S]);
    await q(`DELETE FROM notification WHERE "schoolId" = $1`);
    await q(`DELETE FROM audit_log WHERE "schoolId" = $1`);
    await q(`DELETE FROM invoice_adjustment WHERE "schoolId" = $1`);
    await q(`DELETE FROM invoice_line_item WHERE "schoolId" = $1`);
    await q(`DELETE FROM invoice WHERE "schoolId" = $1`);
    await q(`DELETE FROM student_discount WHERE "schoolId" = $1`);
    await q(`DELETE FROM document_sequence WHERE "schoolId" = $1`);
    await q(`DELETE FROM fee_eligibility_rule WHERE "schoolId" = $1`);
    await q(`DELETE FROM fee_schedule_item WHERE "schoolId" = $1`);
    await q(`DELETE FROM fee_generation_run WHERE "schoolId" = $1`);
    await q(`UPDATE fee_schedule SET "supersedesId" = NULL, "approvalRequestId" = NULL WHERE "schoolId" = $1`);
    await q(`DELETE FROM fee_schedule WHERE "schoolId" = $1`);
    await q(`DELETE FROM fee_category WHERE "schoolId" = $1`);
    await q(`DELETE FROM workflow_audit_log WHERE "schoolId" = $1`);
    await q(`DELETE FROM workflow_request WHERE "schoolId" = $1`);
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

  let adaSibling: string;
  let bolaWaiver: string;

  it("a sibling discount rests on a shared guardian — and is refused without one", async () => {
    const d1 = await discounts.request(maker as never, {
      studentId: P1, discountType: "SIBLING", percentBp: 1000, sessionId: SESSION, reason: "Second child at the school",
    });
    adaSibling = d1.id;
    expect(d1).toMatchObject({ status: "PENDING_APPROVAL", currency: "NGN", studentName: "Ada" });
    expect(d1.evidence).toMatch(/Mrs Obi.*Bola/);
    await expect(
      discounts.request(maker as never, { studentId: P4, discountType: "SIBLING", percentBp: 1000, sessionId: SESSION, reason: "says she has a brother" }),
    ).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/No sibling found/) });
  });

  it("a staff-child discount finds the guardian on the staff", async () => {
    const d3 = await discounts.request(maker as never, {
      studentId: P3, discountType: "STAFF_CHILD", amountMinor: 1_000_000, sessionId: SESSION, termId: TERM, reason: "Staff benefit",
    });
    expect(d3.evidence).toBe("guardian Mr Okon is a current member of staff");
    // A pupil is not a member of staff, whatever the request says.
    await expect(
      discounts.request(maker as never, { studentId: P4, discountType: "STAFF_CHILD", amountMinor: 1, sessionId: SESSION, reason: "x y z", staffUserId: P2 }),
    ).rejects.toMatchObject({ status: 400 });
    await workflow.review(checker as never, d3.approvalRequestId!, "APPROVE");
  });

  it("is maker-checker, and the same discount cannot be live twice — not even past the service", async () => {
    await expect(
      discounts.request(maker as never, { studentId: P1, discountType: "SIBLING", amountMinor: 5, sessionId: SESSION, reason: "again" }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      admin.query(
        `INSERT INTO student_discount (id,"schoolId","studentId","discountType","percentBp",currency,"sessionId",reason,"requestedById","updatedAt")
         VALUES (gen_random_uuid(),$1,$2,'SIBLING',500,'NGN',$3,'raw',$4,now())`,
        [S, P1, SESSION, MAKER],
      ),
    ).rejects.toMatchObject({ code: "23505" });
    // The shape is refused at the database too: a sibling discount with BOTH prices.
    await expect(
      admin.query(
        `INSERT INTO student_discount (id,"schoolId","studentId","discountType","amountMinor","percentBp",currency,"sessionId",reason,"requestedById","updatedAt")
         VALUES (gen_random_uuid(),$1,$2,'SIBLING',5,500,'NGN',$3,'raw',$4,now())`,
        [S, P2, SESSION, MAKER],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    const req = (await discounts.list(maker as never, { status: "PENDING_APPROVAL" })).items.find((x) => x.id === adaSibling)!;
    await expect(workflow.review(maker as never, req.approvalRequestId!, "APPROVE")).rejects.toBeDefined();
    await workflow.review(checker as never, req.approvalRequestId!, "APPROVE");
    const after = (await discounts.list(maker as never, { studentId: P1 })).items[0];
    expect(after).toMatchObject({ status: "ACTIVE", approvedByName: "Checker" });
    // The family is told the good news — the type and terms, not the reason.
    expect(notifications.enqueueMany).toHaveBeenCalledWith(
      expect.anything(),
      [PARENT],
      expect.objectContaining({ type: "BILLING", body: expect.not.stringMatching(/Second child/) }),
    );
  });

  it("the ways out: a sent-back request is withdrawn; one still awaiting a decision is not", async () => {
    const w = await discounts.request(maker as never, { studentId: P2, discountType: "WAIVER", categoryId: boardingCat, sessionId: SESSION, reason: "Boarding waived" });
    await expect(discounts.withdraw(maker as never, w.id, "changed my mind")).rejects.toMatchObject({ status: 400 });
    await workflow.review(checker as never, w.approvalRequestId!, "REQUEST_REVISION", "Which term?");
    const sentBack = (await discounts.list(maker as never, { studentId: P2 })).items[0];
    expect(sentBack).toMatchObject({ approvalState: "REVISION_REQUESTED", can: { withdraw: true } });
    expect((await discounts.withdraw(maker as never, w.id, "will re-request per term")).status).toBe("WITHDRAWN");
    // A closed discount is frozen at the DATABASE, not only in the service.
    expect(await asApp(`UPDATE student_discount SET status = 'ACTIVE' WHERE id = $1`, [w.id])).toBe(0);
    // Resubmitting the withdrawn request cannot bring it back: approval refuses.
    await workflow.submit(maker as never, w.approvalRequestId!);
    await expect(workflow.review(checker as never, w.approvalRequestId!, "APPROVE")).rejects.toMatchObject({ status: 409 });

    const again = await discounts.request(maker as never, { studentId: P2, discountType: "WAIVER", categoryId: boardingCat, sessionId: SESSION, termId: TERM, reason: "Boarding waived this term" });
    bolaWaiver = again.id;
    await workflow.review(checker as never, again.approvalRequestId!, "APPROVE");
    // A full waiver for Dayo (whole bill) — the zero bill.
    const dayo = await discounts.request(maker as never, { studentId: P4, discountType: "WAIVER", sessionId: SESSION, reason: "Bereavement" });
    await workflow.review(checker as never, dayo.approvalRequestId!, "APPROVE");
  });

  it("a published schedule prices each bill by the one rule — its own negative line per discount", async () => {
    let s = await schedules.createSchedule(maker as never, { name: "First term", sessionId: SESSION, termId: TERM, dueDate: "2026-09-30" });
    s = await schedules.addItem(maker as never, s.id, { categoryId: tuitionCat, name: "Tuition", amountMinor: 10_000_000 });
    s = await schedules.addItem(maker as never, s.id, { categoryId: boardingCat, name: "Boarding", amountMinor: 2_000_000 });
    const pv = await schedules.preview(maker as never, s.id);
    // Ada 10% of 12M = 1.2M; Bola boarding 2M; Chidi 1M; Dayo the whole 12M.
    expect(pv).toMatchObject({ toBill: 4, grossMinor: 48_000_000, discountMinor: 16_200_000, totalMinor: 31_800_000, discountedPupils: 4 });
    s = await schedules.submit(maker as never, s.id);
    await workflow.review(checker as never, s.approvalRequestId!, "APPROVE");
    const run = await schedules.publish(maker as never, s.id, { issue: true });
    expect(run).toMatchObject({ created: 4, failed: 0 });

    const bills = (
      await admin.query(`SELECT "studentId", "totalMinor", status, id FROM invoice WHERE "scheduleId" = $1`, [s.id])
    ).rows as Array<{ studentId: string; totalMinor: number; status: string; id: string }>;
    const by = (u: string) => bills.find((b) => b.studentId === u)!;
    expect(by(P1)).toMatchObject({ totalMinor: 10_800_000, status: "ISSUED" });
    expect(by(P2)).toMatchObject({ totalMinor: 10_000_000, status: "ISSUED" });
    expect(by(P3)).toMatchObject({ totalMinor: 11_000_000, status: "ISSUED" });
    // A bill a waiver takes to zero owes nothing — PAID by the one rule, not
    // an ISSUED bill the reminder sweep would chase for ever.
    expect(by(P4)).toMatchObject({ totalMinor: 0, status: "PAID" });

    const lines = (
      await admin.query(
        `SELECT description, "amountMinor", source, "studentDiscountId" FROM invoice_line_item WHERE "invoiceId" = $1 ORDER BY "amountMinor"`,
        [by(P2).id],
      )
    ).rows;
    expect(lines[0]).toEqual({ description: "Fee waiver (Boarding)", amountMinor: -2_000_000, source: "ADJUSTMENT", studentDiscountId: bolaWaiver });
    // Every bill's lines add up to its header — the books agree with themselves.
    const drift = await admin.query(
      `SELECT i.id FROM invoice i JOIN invoice_line_item l ON l."invoiceId" = i.id WHERE i."scheduleId" = $1
       GROUP BY i.id, i."totalMinor" HAVING SUM(l."amountMinor" * l.quantity) <> i."totalMinor"`,
      [s.id],
    );
    expect(drift.rows).toEqual([]);
    expect((await discounts.list(maker as never, { studentId: P1 })).items[0].appliedCount).toBe(1);
  });

  it("an ended discount stops applying to the NEXT bill; the bill already raised keeps it", async () => {
    expect((await discounts.end(maker as never, adaSibling, "Elder sibling has left")).status).toBe("ENDED");
    expect(await asApp(`UPDATE student_discount SET status = 'ACTIVE' WHERE id = $1`, [adaSibling])).toBe(0);
    let s = await schedules.createSchedule(maker as never, { name: "Excursion", sessionId: SESSION, dueDate: "2026-10-15" });
    s = await schedules.addItem(maker as never, s.id, { categoryId: tuitionCat, name: "Trip", amountMinor: 1_000_000 });
    s = await schedules.addRule(maker as never, s.id, { kind: "STUDENT", value: P1 });
    s = await schedules.submit(maker as never, s.id);
    await workflow.review(checker as never, s.approvalRequestId!, "APPROVE");
    await schedules.publish(maker as never, s.id, { issue: false });
    const trip = (await admin.query(`SELECT "totalMinor" FROM invoice WHERE "scheduleId" = $1`, [s.id])).rows[0];
    expect(trip.totalMinor).toBe(1_000_000);
  });

  it("a fully-waived DRAFT, issued later, is PAID — and the family is not told something is due", async () => {
    let s = await schedules.createSchedule(maker as never, { name: "Lab fee", sessionId: SESSION, dueDate: "2026-10-20" });
    s = await schedules.addItem(maker as never, s.id, { categoryId: tuitionCat, name: "Lab", amountMinor: 300_000 });
    s = await schedules.addRule(maker as never, s.id, { kind: "STUDENT", value: P4 });
    s = await schedules.submit(maker as never, s.id);
    await workflow.review(checker as never, s.approvalRequestId!, "APPROVE");
    await schedules.publish(maker as never, s.id, { issue: false });
    const draft = (await admin.query(`SELECT id, "totalMinor", status FROM invoice WHERE "scheduleId" = $1`, [s.id])).rows[0];
    expect(draft).toMatchObject({ totalMinor: 0, status: "DRAFT" });
    notifications.enqueueMany.mockClear();
    const issued = await fees.issueInvoice(maker as never, draft.id);
    expect(issued.status).toBe("PAID");
    const told = JSON.stringify(notifications.enqueueMany.mock.calls);
    expect(told).toMatch(/nothing to pay/);
    expect(told).not.toMatch(/is due on/);
  });

  it("searching by name is one SQL join — paged, counted, and a typed % is a character, not a wildcard", async () => {
    const ada = await discounts.list(maker as never, { q: "ada" });
    expect(ada.total).toBe(1);
    expect(ada.items.map((x) => x.studentName)).toEqual(["Ada"]);
    // Combined with the status filter, on the same predicate as the total.
    expect((await discounts.list(maker as never, { q: "ada", status: "ACTIVE" })).total).toBe(0); // Ada's was ended
    expect((await discounts.list(maker as never, { q: "%" })).total).toBe(0);
    expect((await discounts.list(maker as never, { q: "_" })).total).toBe(0);
    // The register's tab counts are the whole school's, whatever the filter.
    expect(ada.counts.ENDED).toBeGreaterThanOrEqual(1);
  });

  it("the pupil picker searches the roll on the server, capped, with the total", async () => {
    const r = await discounts.searchPupils(maker as never, "o");
    expect(r.items.map((x) => x.name).sort()).toEqual(["Bola", "Chidi", "Dayo"].filter((n) => n.toLowerCase().includes("o")).sort());
    expect(r.total).toBe(r.items.length);
    expect(await discounts.searchPupils(maker as never, "  ")).toEqual({ items: [], total: 0 });
    // Staff are not pupils.
    expect((await discounts.searchPupils(maker as never, "Okon")).total).toBe(0);
  });

  it("a parent holding fee.read cannot see the school's discounts (404, not 403)", async () => {
    await expect(discounts.list(parent as never, {})).rejects.toMatchObject({ status: 404 });
  });

  it("an approved adjustment IS a credit note — numbered from its OWN sequence, printable by the family", async () => {
    const inv = (await admin.query(`SELECT id, reference FROM invoice WHERE "studentId" = $1 AND status = 'ISSUED' LIMIT 1`, [P2])).rows[0] as { id: string; reference: string };
    const a = await ops.requestAdjustment(maker as never, inv.id, { kind: "DISCOUNT", amountMinor: 100_000, reason: "Goodwill" });
    expect(a.creditNoteNumber).toBeNull();
    // Not a document until a second person approves it.
    await expect(ops.creditNotePdf(checker as never, a.id)).rejects.toMatchObject({ status: 404 });
    const approved = await ops.decideAdjustment(checker as never, a.id, true);
    expect(approved.creditNoteNumber).toBe(`CN-${year}-000001`);
    expect(approved.approvedAt).not.toBeNull();
    const b = await ops.requestAdjustment(maker as never, inv.id, { kind: "WAIVER", amountMinor: 50_000, reason: "Sports kit" });
    expect((await ops.decideAdjustment(checker as never, b.id, true)).creditNoteNumber).toBe(`CN-${year}-000002`);
    // The invoice sequence did not move: it stands exactly one past the bills
    // this school has raised, however many the tests above raised.
    const bills = Number((await admin.query(`SELECT count(*) FROM invoice WHERE "schoolId" = $1`, [S])).rows[0].count);
    const seq = (await admin.query(`SELECT kind, "nextValue" FROM document_sequence WHERE "schoolId" = $1 ORDER BY kind`, [S])).rows;
    expect(seq).toEqual([{ kind: "CREDIT_NOTE", nextValue: 3 }, { kind: "INVOICE", nextValue: bills + 1 }]);
    const line = (await admin.query(`SELECT description FROM invoice_line_item WHERE "invoiceId" = $1 AND description LIKE 'Credit note%' ORDER BY description`, [inv.id])).rows;
    expect(line[0].description).toBe(`Credit note CN-${year}-000001 — Discount: Goodwill`);

    const pdf = await ops.creditNotePdf(parent as never, a.id);
    expect(pdf.filename).toBe(`CN-${year}-000001.pdf`);
    expect(pdf.buffer.subarray(0, 4).toString()).toBe("%PDF");
    // Another family's guardian: the same 404 as a note that does not exist.
    await expect(ops.creditNotePdf(otherParent as never, a.id)).rejects.toMatchObject({ status: 404 });
  });
});
