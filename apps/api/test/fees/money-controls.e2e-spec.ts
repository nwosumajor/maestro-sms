// =============================================================================
// Money controls through the REAL workflow engine, on a real Postgres
// =============================================================================
// Findings F9/F21 (and F29's index). The unit spec drives MoneyControlService
// with doubles; this drives the whole path — a request through the real
// engine, its separation of duties, and the finalized hook writing the school
// row in the approval's own transaction.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "money-controls-e2e-secret-0123456789abcdef";
// Settlement requests REFUSE without field encryption (the account number is
// held encrypted until approval), so this suite brings its own key — CI runs
// with none, which is exactly how the plaintext case was found.
process.env.DATA_ENCRYPTION_KEY = process.env.DATA_ENCRYPTION_KEY || Buffer.alloc(32, 3).toString("base64");

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { PrismaClient, prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { WorkflowService } from "../../src/workflow/workflow.service";
import { WorkflowHooksService } from "../../src/workflow/workflow-hooks.service";
import { MoneyControlService } from "../../src/fees/money-control.service";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("money-control changes take two fee approvers (real Postgres)", () => {
  let admin: Pool;
  let privileged: PrismaClient;
  let mc: MoneyControlService;
  let workflow: WorkflowService;
  const SA = randomUUID();
  const MAKER = randomUUID();
  const CHECKER = randomUUID();
  const ROLE = randomUUID();
  let permId: string;
  const principal = (userId: string) => ({
    schoolId: SA,
    userId,
    roles: ["mc-approver"],
    permissions: ["fee.approve", "fee.manage", "workflow.review", "workflow.read", "workflow.create"],
  });

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    privileged = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await admin.query(`INSERT INTO school (id,name,slug,status,currency,"paymentApprovalThresholdMinor","updatedAt") VALUES ($1,'MC',$2,'ACTIVE','NGN',5000000,now())`, [SA, "mc-" + SA.slice(0, 8)]);
    for (const u of [MAKER, CHECKER]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,'MC user','x',now())`, [u, SA, `${u}@mc.test`]);
    }
    const perm = await admin.query(`INSERT INTO permission (id,key) VALUES (gen_random_uuid(),'fee.approve') ON CONFLICT (key) DO UPDATE SET key=EXCLUDED.key RETURNING id`);
    permId = (perm.rows[0] as { id: string }).id;
    await admin.query(`INSERT INTO role (id,name) VALUES ($1,$2)`, [ROLE, "mc-approver-" + ROLE.slice(0, 8)]);
    await admin.query(`INSERT INTO role_permission ("roleId","permissionId") VALUES ($1,$2)`, [ROLE, permId]);
    for (const u of [MAKER, CHECKER]) {
      await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), SA, u, ROLE]);
    }
    const tenant = new PrismaTenantService() as never;
    const audit = new AuditLogService();
    const hooks = new WorkflowHooksService();
    const notifications = { enqueueMany: jest.fn(async () => ({ created: 0, failed: 0 })), notifyPermissionHolders: jest.fn(async () => 0), enqueue: jest.fn() };
    const storage = { download: async () => null, presignUpload: async () => ({ url: "" }), presignDownload: async () => ({ url: "" }), delete: async () => undefined };
    workflow = new WorkflowService(tenant, hooks, notifications as never, storage as never, audit);
    mc = new MoneyControlService(
      tenant,
      audit,
      workflow,
      hooks,
      notifications as never,
      { client: privileged } as never,
      { isConfigured: () => true, createSubaccount: async () => ({ outcome: "ACCEPTED", subaccountCode: "ACCT_e2e", bankName: "GTBank" }), findSubaccountByChange: async () => "NONE" } as never,
      { forSchool: async () => ({ currency: "NGN" }) } as never,
    );
  });

  afterAll(async () => {
    await admin.query(`DELETE FROM notification WHERE "schoolId" = $1`, [SA]);
    await admin.query(`DELETE FROM workflow_audit_log WHERE "schoolId" = $1`, [SA]);
    await admin.query(`DELETE FROM workflow_request WHERE "schoolId" = $1`, [SA]);
    await admin.query(`DELETE FROM audit_log WHERE "schoolId" = $1`, [SA]);
    await admin.query(`DELETE FROM message_credit_entry WHERE "schoolId" = $1`, [SA]);
    await admin.query(`DELETE FROM user_role WHERE "schoolId" = $1`, [SA]);
    await admin.query(`DELETE FROM role_permission WHERE "roleId" = $1`, [ROLE]);
    await admin.query(`DELETE FROM role WHERE id = $1`, [ROLE]);
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [SA]);
    await admin.query(`DELETE FROM school_settlement_account WHERE "schoolId" = $1`, [SA]);
    await admin.query(`DELETE FROM school WHERE id = $1`, [SA]);
    await privileged.$disconnect();
    await admin.end();
    await prisma.$disconnect();
  });

  const threshold = async () =>
    ((await admin.query(`SELECT "paymentApprovalThresholdMinor" AS t FROM school WHERE id=$1`, [SA])).rows[0] as { t: number | null }).t;

  it("a raise waits; the requester cannot approve it; a second fee approver applies it", async () => {
    const out = await mc.changeApprovalThreshold(principal(MAKER) as never, 900_000_000);
    expect(out).toMatchObject({ pendingApproval: true });
    const requestId = (out as { requestId: string }).requestId;
    expect(await threshold()).toBe(5_000_000);
    await expect(workflow.review(principal(MAKER) as never, requestId, "APPROVE")).rejects.toBeDefined();
    // A STAGE holder without workflow.review — the bursar — must SEE what waits
    // on them: the queue used to list only what a non-reviewer had raised.
    const bursar = { schoolId: SA, userId: CHECKER, roles: ["bursar"], permissions: ["fee.approve", "workflow.read"] };
    const queue = await workflow.listRequests(bursar as never, { mine: true });
    expect(queue.items.map((i) => i.id)).toContain(requestId);
    expect(queue.items.find((i) => i.id === requestId)?.awaitingMe).toBe(true);
    expect(await threshold()).toBe(5_000_000);
    await workflow.review(principal(CHECKER) as never, requestId, "APPROVE");
    expect(await threshold()).toBe(900_000_000);
  });

  it("a REJECTED raise changes nothing", async () => {
    await admin.query(`UPDATE school SET "paymentApprovalThresholdMinor"=5000000 WHERE id=$1`, [SA]);
    const out = (await mc.changeApprovalThreshold(principal(MAKER) as never, 800_000_000)) as { requestId: string };
    await workflow.review(principal(CHECKER) as never, out.requestId, "REJECT");
    expect(await threshold()).toBe(5_000_000);
  });

  it("a settlement change is applied ONLY by the approval, with the last four digits", async () => {
    const out = (await mc.requestSettlement(principal(MAKER) as never, { bankCode: "058", accountNumber: "0123456789", accountName: "MC SCHOOL", bankLabel: null })) as { requestId: string };
    let row = (await admin.query(`SELECT "paystackSubaccountCode" AS c FROM school WHERE id=$1`, [SA])).rows[0] as { c: string | null };
    expect(row.c).toBeNull();
    // The full number is not in the request at rest.
    const payload = ((await admin.query(`SELECT payload::text AS p FROM workflow_request WHERE id=$1`, [out.requestId])).rows[0] as { p: string }).p;
    expect(payload).not.toContain("0123456789");
    await workflow.review(principal(CHECKER) as never, out.requestId, "APPROVE");
    row = (await admin.query(`SELECT "paystackSubaccountCode" AS c, "settlementAccountLast4" AS l FROM school WHERE id=$1`, [SA])).rows[0] as { c: string; l: string };
    expect(row).toEqual({ c: "ACCT_e2e", l: "6789" });
  });

  it("F29: the database itself refuses a second PURCHASE for one gateway reference", async () => {
    const ins = () =>
      admin.query(
        `INSERT INTO message_credit_entry (id,"schoolId","deltaCredits",reason,reference) VALUES (gen_random_uuid(),$1,10,'PURCHASE','CRD-dup')`,
        [SA],
      );
    await ins();
    await expect(ins()).rejects.toMatchObject({ code: "23505" });
  });

  it("the threshold setter writes only for the school the transaction is scoped to — never another", async () => {
    const app = new Pool({ connectionString: APP_URL });
    const c = await app.connect();
    const OTHER = randomUUID();
    await admin.query(`INSERT INTO school (id,name,slug,"updatedAt") VALUES ($1,'Other',$2,now())`, [OTHER, "mc-other-" + OTHER.slice(0, 8)]);
    const asSchool = async (scope: string, target: string, minor: number | null) => {
      await c.query("BEGIN");
      try {
        await c.query(`SELECT set_config('app.current_school_id', $1, true)`, [scope]);
        await c.query(`SELECT set_school_payment_approval_threshold($1::uuid, $2::integer)`, [target, minor]);
        await c.query("COMMIT");
      } catch (e) {
        await c.query("ROLLBACK");
        throw e;
      }
    };
    try {
      // The app role holds no UPDATE on `school` at all — only this setter.
      await c.query("BEGIN");
      await expect(c.query(`UPDATE school SET "paymentApprovalThresholdMinor" = 1 WHERE id = $1`, [SA])).rejects.toMatchObject({ code: "42501" });
      await c.query("ROLLBACK");
      await expect(asSchool(SA, OTHER, 1)).rejects.toMatchObject({ code: "42501" });
      await expect(asSchool(SA, SA, -1)).rejects.toMatchObject({ code: "22023" });
      await asSchool(SA, SA, 7_000_000);
      expect((await admin.query(`SELECT "paymentApprovalThresholdMinor" AS t FROM school WHERE id = $1`, [SA])).rows[0]).toEqual({ t: 7_000_000 });
      await asSchool(SA, SA, null); // back to the default
      expect((await admin.query(`SELECT "paymentApprovalThresholdMinor" AS t FROM school WHERE id = ANY($1) ORDER BY t NULLS FIRST`, [[SA, OTHER]])).rows).toEqual([{ t: null }, { t: null }]);
    } finally {
      c.release();
      await app.end();
      await admin.query(`DELETE FROM school WHERE id = $1`, [OTHER]);
    }
  });
});
