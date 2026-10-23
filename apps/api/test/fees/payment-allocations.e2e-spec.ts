// =============================================================================
// Payment allocations — the invariant, at the database (finance stage 5a)
// =============================================================================
// From stage 5 "paid" is the sum of an invoice's allocations. That is only
// safe if it can never drift from the payments — so it is enforced by a
// DEFERRED constraint trigger, and this proves it on Postgres:
//   1. a POSTED payment with no (or a partial) allocation cannot commit;
//   2. a payment that is not POSTED cannot carry one;
//   3. money is never applied across currencies or schools;
//   4. one payment CAN be spread over two invoices of its own currency (stage
//      5b's multi-invoice payments) — provided it is spread in full;
//   5. allocations are append-only to the app role;
//   6. through the real record → approve → refund flows, the OLD definition
//      (signed POSTED payments) and the NEW one (allocations) agree exactly.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "payment-allocations-e2e-secret-0123456789abcdef";

import { Pool, type PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { NotificationService } from "../../src/notifications/notification.service";
import { FeesService } from "../../src/fees/fees.service";
import { RefundService } from "../../src/fees/refund.service";
import { WorkflowService } from "../../src/workflow/workflow.service";
import { WorkflowHooksService } from "../../src/workflow/workflow-hooks.service";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("payment allocations: the invariant (real Postgres)", () => {
  let admin: Pool;
  let app: Pool;
  let fees: FeesService;
  let workflow: WorkflowService;
  let refunds: RefundService;
  const S = randomUUID();
  const OTHER = randomUUID();
  const MAKER = randomUUID();
  const CHECKER = randomUUID();
  const PUPIL = randomUUID();
  const NGN1 = randomUUID();
  const NGN2 = randomUUID();
  const USD = randomUUID();
  const OTHER_INV = randomUUID();
  const FLOW = randomUUID();
  const APPROVER_ROLE = randomUUID();

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    app = new Pool({ connectionString: APP_URL });
    for (const [id, slug] of [[S, "pa5-"], [OTHER, "pa5o-"]]) {
      await admin.query(`INSERT INTO school (id,name,slug,status,currency,"updatedAt") VALUES ($1,'PA5',$2,'ACTIVE','NGN',now())`, [id, slug + id.slice(0, 8)]);
    }
    for (const [u, n] of [[MAKER, "Maker"], [CHECKER, "Checker"], [PUPIL, "Pupil"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, S, `${u}@pa5.test`, n]);
    }
    const perm = await admin.query(`INSERT INTO permission (id,key) VALUES (gen_random_uuid(),'fee.approve') ON CONFLICT (key) DO UPDATE SET key=EXCLUDED.key RETURNING id`);
    await admin.query(`INSERT INTO role (id,name) VALUES ($1,$2)`, [APPROVER_ROLE, "pa5-approver-" + APPROVER_ROLE.slice(0, 8)]);
    await admin.query(`INSERT INTO role_permission ("roleId","permissionId") VALUES ($1,$2)`, [APPROVER_ROLE, perm.rows[0].id]);
    await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, CHECKER, APPROVER_ROLE]);
    const inv = (id: string, school: string, currency: string, total: number, ref: string) =>
      admin.query(
        `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","updatedAt")
         VALUES ($1,$2,$3,$4,'ISSUED',$5,$6,now(),$7,now())`,
        [id, school, PUPIL, ref, currency, total, MAKER],
      );
    await inv(NGN1, S, "NGN", 100_000, "PA5-1");
    await inv(NGN2, S, "NGN", 100_000, "PA5-2");
    await inv(USD, S, "USD", 100_000, "PA5-3");
    await inv(OTHER_INV, OTHER, "NGN", 100_000, "PA5-4");
    await inv(FLOW, S, "NGN", 10_000_000, "PA5-5");
    const tenant = new PrismaTenantService() as never;
    const audit = new AuditLogService();
    const notifications = new NotificationService(tenant, audit, { add: jest.fn() } as never);
    fees = new FeesService(tenant, audit, notifications, { isConfigured: () => false } as never, { forSchool: async () => ({ currency: "NGN", timezone: "Africa/Lagos" }) } as never);
    const hooks = new WorkflowHooksService();
    workflow = new WorkflowService(tenant, hooks, notifications, {} as never, audit);
    refunds = new RefundService(tenant, audit, workflow, hooks, notifications, { isConfigured: () => false } as never, { client: null } as never);
  });

  afterAll(async () => {
    for (const sid of [S, OTHER]) {
      for (const t of ["notification_delivery", "notification", "audit_log", "workflow_audit_log", "workflow_request", "refund_request", "receipt", "document_sequence", "payment_allocation", "payment", "invoice", "user_role"]) {
        await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [sid]);
      }
    }
    await admin.query(`DELETE FROM role_permission WHERE "roleId" = $1`, [APPROVER_ROLE]);
    await admin.query(`DELETE FROM role WHERE id = $1`, [APPROVER_ROLE]);
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM school WHERE id = ANY($1)`, [[S, OTHER]]);
    await app.end();
    await admin.end();
    await prisma.$disconnect();
  });

  /** One transaction, as a writer would run it; resolves to the commit's error, if any. */
  const inTx = async (fn: (c: PoolClient) => Promise<void>): Promise<{ code?: string; message?: string } | null> => {
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      await fn(c);
      await c.query("COMMIT");
      return null;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      return e as { code?: string; message?: string };
    } finally {
      c.release();
    }
  };
  const pay = (c: PoolClient, id: string, invoiceId: string, amount: number, status = "POSTED", kind = "PAYMENT") =>
    c.query(
      `INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,kind,status,"recordedById") VALUES ($1,$2,$3,$4,'CASH',$5::"PaymentKind",$6::"PaymentStatus",$7)`,
      [id, S, invoiceId, amount, kind, status, MAKER],
    );
  const alloc = (c: PoolClient, paymentId: string, invoiceId: string, amount: number, school = S) =>
    c.query(
      `INSERT INTO payment_allocation (id,"schoolId","paymentId","invoiceId","amountMinor","allocatedById") VALUES (gen_random_uuid(),$1,$2,$3,$4,$5)`,
      [school, paymentId, invoiceId, amount, MAKER],
    );

  it("a POSTED payment with no allocation — or a partial one — cannot commit", async () => {
    expect(await inTx(async (c) => { await pay(c, randomUUID(), NGN1, 30_000); })).toMatchObject({ code: "23514", message: expect.stringMatching(/fully allocated/) });
    const id = randomUUID();
    expect(await inTx(async (c) => { await pay(c, id, NGN1, 30_000); await alloc(c, id, NGN1, 20_000); })).toMatchObject({ code: "23514" });
  });

  it("a payment that is not POSTED cannot carry an allocation", async () => {
    const id = randomUUID();
    expect(await inTx(async (c) => { await pay(c, id, NGN1, 30_000, "PENDING_APPROVAL"); await alloc(c, id, NGN1, 30_000); })).toMatchObject({
      code: "23514",
      message: expect.stringMatching(/only a POSTED payment/),
    });
  });

  it("money is never applied across currencies or schools", async () => {
    const a = randomUUID();
    expect(await inTx(async (c) => { await pay(c, a, NGN1, 30_000); await alloc(c, a, USD, 30_000); })).toMatchObject({ code: "23514", message: expect.stringMatching(/another currency or school/) });
    const b = randomUUID();
    expect(await inTx(async (c) => { await pay(c, b, NGN1, 30_000); await alloc(c, b, OTHER_INV, 30_000); })).toMatchObject({ code: "23514" });
  });

  it("one payment spread IN FULL over two invoices of its own currency commits (stage 5b)", async () => {
    const id = randomUUID();
    expect(await inTx(async (c) => { await pay(c, id, NGN1, 60_000); await alloc(c, id, NGN1, 40_000); await alloc(c, id, NGN2, 20_000); })).toBeNull();
    const paid = (await admin.query(`SELECT "invoiceId", SUM("amountMinor")::int AS paid FROM payment_allocation WHERE "paymentId" = $1 GROUP BY 1 ORDER BY 2 DESC`, [id])).rows;
    expect(paid).toEqual([{ invoiceId: NGN1, paid: 40_000 }, { invoiceId: NGN2, paid: 20_000 }]);
  });

  it("allocations are append-only to the app role", async () => {
    const row = (await admin.query(`SELECT id FROM payment_allocation WHERE "schoolId" = $1 LIMIT 1`, [S])).rows[0];
    const c = await app.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SELECT set_config('app.current_school_id', $1, true)`, [S]);
      await expect(c.query(`UPDATE payment_allocation SET "amountMinor" = 1 WHERE id = $1`, [row.id])).rejects.toMatchObject({ code: "42501" });
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      c.release();
    }
    const c2 = await app.connect();
    try {
      await c2.query("BEGIN");
      await c2.query(`SELECT set_config('app.current_school_id', $1, true)`, [S]);
      await expect(c2.query(`DELETE FROM payment_allocation WHERE id = $1`, [row.id])).rejects.toMatchObject({ code: "42501" });
    } finally {
      await c2.query("ROLLBACK").catch(() => undefined);
      c2.release();
    }
  });

  it("through record → approve → refund, the old and new definitions of paid agree exactly", async () => {
    const maker = { schoolId: S, userId: MAKER, roles: ["accountant"], permissions: ["fee.read", "fee.manage"] };
    const checker = { schoolId: S, userId: CHECKER, roles: ["bursar"], permissions: ["fee.read", "fee.manage", "fee.approve"] };
    await fees.recordPayment(maker as never, FLOW, { amountMinor: 1_000_000, method: "CASH" } as never);
    // Above the school's threshold: held for a second person, then approved.
    const big = (await fees.recordPayment(maker as never, FLOW, { amountMinor: 6_000_000, method: "BANK_TRANSFER" } as never)) as { id: string; status: string };
    expect(big.status).toBe("PENDING_APPROVAL");
    await fees.approvePayment(checker as never, big.id);
    // Every refund waits for a second person — a refund REQUEST on the payment
    // it returns (stage 7a), approved through the workflow, then paid out.
    const processor = { ...maker, permissions: [...maker.permissions, "fee.refund.request", "fee.refund.process"] };
    const asked = await refunds.request(processor as never, big.id, { amountMinor: 500_000, reason: "overcharged", idempotencyKey: "pa5-refund-flow" });
    await workflow.review({ ...checker, permissions: [...checker.permissions, "workflow.review"] } as never, asked.requestId!, "APPROVE");
    await refunds.recordPayout(processor as never, asked.id, { method: "CASH", reference: "VOUCHER-1" });
    const [both] = (
      await admin.query(
        `SELECT (SELECT COALESCE(SUM(CASE WHEN kind = 'REFUND' THEN -"amountMinor" ELSE "amountMinor" END), 0)
                   FROM payment WHERE "invoiceId" = $1 AND status = 'POSTED')::int AS old_paid,
                (SELECT COALESCE(SUM("amountMinor"), 0) FROM payment_allocation WHERE "invoiceId" = $1)::int AS new_paid,
                (SELECT status::text FROM invoice WHERE id = $1) AS status`,
        [FLOW],
      )
    ).rows;
    expect(both.old_paid).toBe(6_500_000);
    expect(both.new_paid).toBe(both.old_paid);
    expect(both.status).toBe("PARTIALLY_PAID");
    const detail = await fees.getInvoice(checker as never, FLOW);
    expect(detail).toMatchObject({ amountPaidMinor: 6_500_000, balanceMinor: 3_500_000 });
  });
});
