// =============================================================================
// A bank / teller reference recorded twice (finance stage 6c)
// =============================================================================
// The same transfer reference or slip number on two payments is, almost always,
// the same money recorded twice — and the second record makes the school think
// it was paid twice. Real engine, real Postgres:
//   1. a reference already used is refused (409) naming the earlier payment —
//      trimmed and case-insensitive, on ANOTHER pupil's invoice too;
//   2. confirming it is a different payment records it, and the audit says so;
//   3. the across-invoices door (5b) refuses it the same way;
//   4. a refund may cite the reference of the payment it returns;
//   5. two QUEUED payments carrying the same slip each show the OTHER to the
//      approver — never themselves;
//   6. a rejected payment no longer counts.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "slip-twice-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { WorkflowService } from "../../src/workflow/workflow.service";
import { WorkflowHooksService } from "../../src/workflow/workflow-hooks.service";
import { FeesService } from "../../src/fees/fees.service";
import { AllocationService } from "../../src/fees/allocation.service";

jest.setTimeout(180_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("a slip recorded twice (real Postgres)", () => {
  let admin: Pool;
  let fees: FeesService;
  const S = randomUUID();
  const BURSAR = randomUUID();
  const CHECKER = randomUUID();
  const CASHIER = randomUUID();
  const ADA = randomUUID();
  const BOLA = randomUUID();
  const INV_A = randomUUID();
  const INV_A2 = randomUUID();
  const INV_B = randomUUID();
  const notifications = {
    enqueueMany: jest.fn(async () => ({ created: 0, failed: 0 })),
    notifyPermissionHolders: jest.fn(async () => 0),
    enqueue: jest.fn(async () => ({})),
  };
  const bursar = { schoolId: S, userId: BURSAR, roles: ["bursar"], permissions: ["fee.read", "fee.manage", "fee.approve"] };
  const checker = { schoolId: S, userId: CHECKER, roles: ["bursar"], permissions: ["fee.read", "fee.manage", "fee.approve"] };
  const cashier = { schoolId: S, userId: CASHIER, roles: ["cashier"], permissions: ["fee.read", "fee.payment.record"] };

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    await admin.query(
      `INSERT INTO school (id,name,slug,status,currency,"paymentApprovalThresholdMinor","updatedAt") VALUES ($1,'Slips',$2,'ACTIVE','NGN',100000000,now())`,
      [S, "slips-" + S.slice(0, 8)],
    );
    for (const [u, n] of [[BURSAR, "Bursar"], [CHECKER, "Checker"], [CASHIER, "Cashier"], [ADA, "Ada"], [BOLA, "Bola"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, S, `${u}@slips.test`, n]);
    }
    const role = ((await admin.query(`INSERT INTO role (id,name) VALUES (gen_random_uuid(),'student') ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name RETURNING id`)).rows[0] as { id: string }).id;
    for (const u of [ADA, BOLA]) await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, u, role]);
    for (const [id, pupil, ref] of [[INV_A, ADA, "SL-A"], [INV_A2, ADA, "SL-A2"], [INV_B, BOLA, "SL-B"]]) {
      await admin.query(
        `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","issuedAt","updatedAt")
         VALUES ($1,$2,$3,$4,'ISSUED','NGN',500000,'2027-01-10'::date,$5,now(),now())`,
        [id, S, pupil, ref, BURSAR],
      );
    }
    const tenant = new PrismaTenantService();
    const audit = new AuditLogService();
    const hooks = new WorkflowHooksService();
    const storage = { download: async () => null, presignUpload: async () => ({ url: "" }), presignDownload: async () => ({ url: "" }), delete: async () => undefined };
    const workflow = new WorkflowService(tenant as never, hooks, notifications as never, storage as never, audit);
    const allocation = new AllocationService(tenant as never, audit, workflow, hooks, notifications as never);
    const region = { forSchool: async () => ({ currency: "NGN", timezone: "Africa/Lagos", locale: "en-NG" }) } as never;
    fees = new FeesService(tenant as never, audit, notifications as never, { isConfigured: () => false } as never, region, allocation);
  });

  afterAll(async () => {
    for (const t of ["notification", "audit_log", "receipt", "document_sequence", "payment_allocation", "payment", "invoice", "user_role"]) {
      await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [S]);
    }
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM school WHERE id = $1`, [S]);
    await admin.end();
    await prisma.$disconnect();
  });

  let firstId = "";

  it("refuses a reference already used — trimmed, any case, on another pupil's bill — naming the earlier payment", async () => {
    const first = (await fees.recordPayment(bursar as never, INV_A, { amountMinor: 100_000, method: "BANK_TRANSFER", reference: "TRF-777" })) as { id: string };
    firstId = first.id;
    await expect(
      fees.recordPayment(bursar as never, INV_B, { amountMinor: 100_000, method: "BANK_TRANSFER", reference: "  trf-777 " }),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({
        code: "DUPLICATE_REFERENCE",
        message: expect.stringMatching(/TRF-777.*Ada.*SL-A.*Bursar/),
        earlier: expect.objectContaining({ paymentId: firstId, invoiceReference: "SL-A", studentName: "Ada" }),
      }),
    });
    const n = await admin.query(`SELECT count(*)::int AS n FROM payment WHERE "invoiceId" = $1`, [INV_B]);
    expect(n.rows[0].n).toBe(0); // nothing recorded
  });

  it("records it once the recorder confirms it is a different payment — and the audit says so", async () => {
    const second = (await fees.recordPayment(bursar as never, INV_B, {
      amountMinor: 100_000, method: "BANK_TRANSFER", reference: "  trf-777 ", confirmDuplicateReference: true,
    })) as { id: string; reference: string };
    expect(second.reference).toBe("trf-777"); // stored trimmed
    // Keyed at the desk — what the end-of-day report counts (a rail's is not).
    const m = await admin.query(`SELECT manual FROM payment WHERE id = ANY($1)`, [[firstId, second.id]]);
    expect(m.rows.map((r) => r.manual)).toEqual([true, true]);
    const a = await admin.query(`SELECT metadata FROM audit_log WHERE "schoolId" = $1 AND action = 'fee.payment.record' AND "entityId" = $2`, [S, INV_B]);
    expect(a.rows[0].metadata).toMatchObject({ duplicateReferenceConfirmed: { reference: "TRF-777", earlierPaymentId: firstId } });
  });

  it("refuses it at the across-invoices door the same way", async () => {
    await expect(
      fees.recordPaymentAcross(bursar as never, ADA, { amountMinor: 50_000, currency: "NGN", method: "BANK_TRANSFER", reference: "TRF-777" }),
    ).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: "DUPLICATE_REFERENCE" }) });
  });

  it("does not refuse a REFUND that cites a reference already used — it is not money received", async () => {
    // (On the SAME bill the stage-4 key, one charge one payment, still applies
    // to any two standing payments; this is the duplicate WARNING, school-wide.)
    await fees.recordPayment(bursar as never, INV_A2, { amountMinor: 30_000, method: "BANK_TRANSFER", reference: "RET-1" });
    const refund = (await fees.recordPayment(bursar as never, INV_A, { amountMinor: 10_000, method: "BANK_TRANSFER", kind: "REFUND", reference: "RET-1" })) as { status: string };
    expect(refund.status).toBe("PENDING_APPROVAL"); // refunds always wait — but it was not refused
  });

  it("shows the approver, beside each of two queued payments with one slip, the OTHER one — never itself", async () => {
    const p1 = (await fees.recordPayment(cashier as never, INV_A2, { amountMinor: 20_000, method: "CASH", reference: "SLIP-42" })) as { id: string };
    const p2 = (await fees.recordPayment(cashier as never, INV_B, { amountMinor: 20_000, method: "CASH", reference: "slip-42", confirmDuplicateReference: true })) as { id: string };
    const queue = await fees.listPendingPayments(checker as never);
    const row1 = queue.items.find((i) => i.id === p1.id)!;
    const row2 = queue.items.find((i) => i.id === p2.id)!;
    expect(row1.referenceUsedBy?.paymentId).toBe(p2.id);
    expect(row2.referenceUsedBy?.paymentId).toBe(p1.id);
    expect(row1.reference).toBe("SLIP-42");
  });

  it("forgets a REJECTED payment's reference — the corrected payment can carry the same slip, on the same bill", async () => {
    const pay = (await fees.recordPayment(cashier as never, INV_A2, { amountMinor: 5_000, method: "CASH", reference: "ONCE-ONLY" })) as { id: string };
    await fees.rejectPayment(checker as never, pay.id);
    const again = (await fees.recordPayment(bursar as never, INV_A2, { amountMinor: 5_000, method: "CASH", reference: "ONCE-ONLY" })) as { status: string };
    expect(again.status).toBe("POSTED");
  });
});
