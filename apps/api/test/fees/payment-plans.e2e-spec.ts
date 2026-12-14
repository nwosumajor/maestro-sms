// =============================================================================
// PaymentPlansService — installments + credit ledger (real DB)
// =============================================================================
// Proves: plan validation (sum must equal the invoice total), derived tranche
// states from cumulative payments, prepayment webhook credit (idempotent),
// applying credit to an invoice (APPLIED entry + CREDIT payment, atomically),
// and the overpayment double-entry move (system REFUND on the source invoice +
// OVERPAYMENT credit — collections never double-count).
//
// Needs TEST_DATABASE_URL (app role; also DATABASE_URL for the Prisma
// singleton) + TEST_ADMIN_URL (superuser, to seed). Skips otherwise.
// =============================================================================

import { withAllocation } from "../support/posted-payment";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { PaymentPlansService } from "../../src/fees/payment-plans.service";
import { NotificationService } from "../../src/notifications/notification.service";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import type { Principal } from "../../src/integrity/integrity.foundation";
import { SchoolRegionService } from "../../src/foundation/school-region.service";

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("PaymentPlansService installments + credit (real Postgres)", () => {
  let admin: Pool;
  let svc: PaymentPlansService;

  const SA = randomUUID();
  const STAFF = randomUUID();
  const GUARDIAN = randomUUID();
  const STUDENT = randomUUID();
  const planInvoice = randomUUID(); // 90k, 3 tranches
  const overpaidInvoice = randomUUID(); // 20k total, 30k paid
  const targetInvoice = randomUUID(); // 25k — credit applied here

  const staff = (): Principal => ({ userId: STAFF, schoolId: SA, roles: ["school_admin"], permissions: ["fee.manage"] });
  const guardian = (): Principal => ({ userId: GUARDIAN, schoolId: SA, roles: ["parent"], permissions: ["fee.read"] });

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    await admin.query(`INSERT INTO school (id,name,slug,"updatedAt") VALUES ($1,'PP',$2,now())`, [SA, "pp-" + SA]);
    for (const [u, name] of [[STAFF, "Staff"], [GUARDIAN, "Guardian"], [STUDENT, "Pp Student"]] as const) {
      await admin.query(
        `INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`,
        [u, SA, u + "@pp", name],
      );
    }
    await admin.query(`INSERT INTO parent_child (id,"schoolId","parentId","studentId") VALUES ($1,$2,$3,$4)`, [
      randomUUID(),
      SA,
      GUARDIAN,
      STUDENT,
    ]);
    for (const [id, ref, total, status] of [
      [planInvoice, "INV-PP-PLAN", 90_000, "ISSUED"],
      [overpaidInvoice, "INV-PP-OVER", 20_000, "PAID"],
      [targetInvoice, "INV-PP-TGT", 25_000, "ISSUED"],
    ] as const) {
      await admin.query(
        `INSERT INTO invoice (id,"schoolId","studentId",reference,status,"totalMinor","dueDate","createdById","updatedAt")
         VALUES ($1,$2,$3,$4,$5,$6,now() + interval '30 days',$7,now())`,
        [id, SA, STUDENT, ref, status, total, STAFF],
      );
    }
    // The overpaid invoice: 30k posted against a 20k bill.
    await admin.query(
      withAllocation(`INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,"recordedById") VALUES ($1,$2,$3,30000,'CASH',$4)`),
      [randomUUID(), SA, overpaidInvoice, STAFF],
    );
    // A partial payment on the plan invoice: covers tranche 1 (30k) only.
    await admin.query(
      withAllocation(`INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,"recordedById") VALUES ($1,$2,$3,30000,'CASH',$4)`),
      [randomUUID(), SA, planInvoice, STAFF],
    );

    const tenant = new PrismaTenantService() as never;
    const audit = new AuditLogService();
    const queue = { add: jest.fn().mockResolvedValue(undefined) };
    const notifications = new NotificationService(tenant, audit, queue as never);
    svc = new PaymentPlansService(tenant, audit, notifications, { isConfigured: () => true } as never, // The REAL region service: this suite runs against Postgres, and the
      // tranche states now depend on the SCHOOL's calendar day, which a stub
      // returning a fixed currency cannot answer.
      new SchoolRegionService(tenant));
  });

  afterAll(async () => {
    for (const t of [
      "platform_held_receipt",
      "student_credit_entry",
      "invoice_installment",
      "receipt", "document_sequence", "payment_allocation", "payment",
      "invoice",
      "notification_delivery",
      "notification",
      "audit_log",
      "parent_child",
    ]) {
      await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [SA]);
    }
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [SA]);
    await admin.query(`DELETE FROM school WHERE id = $1`, [SA]);
    await admin.end();
    await prisma.$disconnect();
  });

  it("rejects a plan whose tranches don't sum to the invoice total", async () => {
    await expect(
      svc.setPlan(staff(), planInvoice, [
        { dueDate: "2026-08-01", amountMinor: 10_000 },
        { dueDate: "2026-09-01", amountMinor: 10_000 },
      ]),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("sets a plan and derives tranche states from cumulative payments", async () => {
    // 30k already paid -> tranche 1 (30k, past due date) is PAID, tranche 2
    // (overdue date, unpaid) is OVERDUE, tranche 3 (future) is UPCOMING.
    // The future date is computed: a literal one ("2026-12-01") turned into a
    // past date on the calendar and failed CI on every branch from that day.
    const nextYear = `${new Date().getUTCFullYear() + 1}-06-01`;
    const plan = await svc.setPlan(staff(), planInvoice, [
      { dueDate: "2026-06-01", amountMinor: 30_000 },
      { dueDate: "2026-07-01", amountMinor: 30_000 },
      { dueDate: nextYear, amountMinor: 30_000 },
    ]);
    expect(plan.tranches.map((t) => t.state)).toEqual(["PAID", "OVERDUE", "UPCOMING"]);
    // The guardian sees the same plan (scoped read), an outsider would 404.
    const seen = await svc.getPlan(guardian(), planInvoice);
    expect(seen.tranches).toHaveLength(3);
  });

  // CREDIT IS APPLIED AUTOMATICALLY (fees/credit-apply.ts): a prepayment no
  // longer sits as a balance while the pupil has open bills — it pays them,
  // oldest due first. These three used to assert the balance sat there.
  it("prepayment webhook credits the ledger ONCE, and spends it on the pupil's open bills", async () => {
    const evt = {
      event: "charge.success",
      data: {
        amount: 40_000,
        reference: "PP-PRE-1",
        metadata: { kind: "prepay", schoolId: SA, studentId: STUDENT, payerId: GUARDIAN },
      },
    } as never;
    await svc.applyPrepayment(evt);
    await svc.applyPrepayment(evt); // retry — must not double-credit
    const pre = await admin.query(`SELECT "deltaMinor" FROM student_credit_entry WHERE "studentId"=$1 AND reason='PREPAYMENT'`, [STUDENT]);
    expect(pre.rows.map((r) => Number((r as { deltaMinor: number }).deltaMinor))).toEqual([40_000]);
    // Open bills owe 60k (plan) + 25k (target): all 40k is spent on them.
    const spent = await admin.query(
      `SELECT COALESCE(SUM("amountMinor"),0) AS s FROM payment WHERE "invoiceId" = ANY($1::uuid[]) AND kind='CREDIT' AND status='POSTED'`,
      [[planInvoice, targetInvoice]],
    );
    expect(Number((spent.rows[0] as { s: string }).s)).toBe(40_000);
    const bal = await svc.creditBalance(guardian(), STUDENT);
    expect(bal.balanceMinor).toBe(0);
    // Each application is an APPLIED entry naming its bill, audited as automatic.
    const applied = await admin.query(`SELECT reference FROM student_credit_entry WHERE "studentId"=$1 AND reason='APPLIED'`, [STUDENT]);
    expect(applied.rows.length).toBeGreaterThan(0);
    const audits = await admin.query(`SELECT metadata FROM audit_log WHERE "schoolId"=$1 AND action='fee.credit.apply'`, [SA]);
    expect(audits.rows.every((r) => (r as { metadata: { auto: boolean } }).metadata.auto === true)).toBe(true);
  });

  it("the Apply credit button, with nothing left to apply, is refused", async () => {
    await expect(svc.applyCreditToInvoice(staff(), targetInvoice)).rejects.toMatchObject({ status: 400 });
  });

  it("moves an overpayment to credit as a double-entry (system REFUND + OVERPAYMENT entry), then spends it", async () => {
    const { movedMinor, appliedMinor } = await svc.moveOverpaymentToCredit(staff(), overpaidInvoice);
    expect(movedMinor).toBe(10_000);
    const refund = await admin.query(
      `SELECT kind,status,"amountMinor" FROM payment WHERE "invoiceId" = $1 AND kind = 'REFUND'`,
      [overpaidInvoice],
    );
    expect(refund.rows[0]).toMatchObject({ kind: "REFUND", status: "POSTED", amountMinor: 10_000 });
    // 45k still owed on the open bills, so the 10k moved is spent at once.
    expect(appliedMinor).toBe(10_000);
    const bal = await svc.creditBalance(staff(), STUDENT);
    expect(bal.balanceMinor).toBe(0);
    // Not overpaid any more -> a second move is refused.
    await expect(svc.moveOverpaymentToCredit(staff(), overpaidInvoice)).rejects.toMatchObject({ status: 400 });
  });
});
