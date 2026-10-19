// =============================================================================
// Moving an overpayment to credit takes the invoice's lock (stage 5b)
// =============================================================================
// `moveOverpaymentToCredit` read the excess and then moved it, with no lock: two
// presses — or two members of staff — could each read the same excess and each
// move it, doubling the pupil's credit and taking the invoice below zero paid.
// It now takes the invoice row lock every money writer takes.
//
// Proven by INTERLEAVING, not by firing requests and hoping: a second
// connection takes the invoice's lock first and moves the excess itself; the
// service must WAIT for it, then find nothing left to move. Without the lock it
// does not wait — it moves the excess a second time.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "overpayment-lock-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { PaymentPlansService } from "../../src/fees/payment-plans.service";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("moving an overpayment to credit is serialised on the invoice (real Postgres)", () => {
  let admin: Pool;
  let plans: PaymentPlansService;
  const S = randomUUID();
  const STAFF = randomUUID();
  const PUPIL = randomUUID();
  const INV = randomUUID();
  const staff = { schoolId: S, userId: STAFF, roles: ["accountant"], permissions: ["fee.read", "fee.manage"] };

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    await admin.query(`INSERT INTO school (id,name,slug,status,currency,"updatedAt") VALUES ($1,'OL',$2,'ACTIVE','NGN',now())`, [S, "ol-" + S.slice(0, 8)]);
    for (const u of [STAFF, PUPIL]) await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,'OL','x',now())`, [u, S, `${u}@ol.test`]);
    await admin.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","updatedAt") VALUES ($1,$2,$3,'OL-1','PAID','NGN',10000,now(),$4,now())`,
      [INV, S, PUPIL, STAFF],
    );
    // Paid 15,000 on a 10,000 bill: 5,000 overpaid.
    await admin.query(
      `WITH p AS (INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,"recordedById") VALUES (gen_random_uuid(),$1,$2,15000,'CASH',$3) RETURNING id)
       INSERT INTO payment_allocation (id,"schoolId","paymentId","invoiceId","amountMinor","allocatedById") SELECT gen_random_uuid(),$1,id,$2,15000,$3 FROM p`,
      [S, INV, STAFF],
    );
    plans = new PaymentPlansService(new PrismaTenantService() as never, new AuditLogService(), { enqueue: jest.fn(), enqueueMany: jest.fn() } as never, { isConfigured: () => false } as never, { forSchool: async () => ({ currency: "NGN", timezone: "Africa/Lagos" }) } as never);
  });

  afterAll(async () => {
    for (const t of ["audit_log", "student_credit_entry", "receipt", "document_sequence", "payment_allocation", "payment", "invoice"]) await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM school WHERE id = $1`, [S]);
    await admin.end();
    await prisma.$disconnect();
  });

  it("waits for a concurrent mover, then finds nothing left to move — the credit is not doubled", async () => {
    const other = await admin.connect();
    try {
      await other.query("BEGIN");
      await other.query(`SELECT id FROM invoice WHERE id = $1 FOR UPDATE`, [INV]);
      // The service starts while the other mover holds the lock.
      let settled = false;
      const outcome = plans.moveOverpaymentToCredit(staff as never, INV).then(
        (r) => { settled = true; return r; },
        (e) => { settled = true; return e as Error; },
      );
      await new Promise((r) => setTimeout(r, 600));
      expect(settled).toBe(false); // it is WAITING on the lock
      // The other mover moves the 5,000 and commits.
      const refund = randomUUID();
      await other.query(`INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,kind,"recordedById") VALUES ($1,$2,$3,5000,'OTHER','REFUND',$4)`, [refund, S, INV, STAFF]);
      await other.query(`INSERT INTO payment_allocation (id,"schoolId","paymentId","invoiceId","amountMinor","allocatedById") VALUES (gen_random_uuid(),$1,$2,$3,-5000,$4)`, [S, refund, INV, STAFF]);
      await other.query(`INSERT INTO student_credit_entry (id,"schoolId","studentId","deltaMinor",currency,reason,reference) VALUES (gen_random_uuid(),$1,$2,5000,'NGN','OVERPAYMENT',$3)`, [S, PUPIL, INV]);
      await other.query("COMMIT");
      const r = await outcome;
      expect(r).toBeInstanceOf(Error);
      expect((r as Error).message).toMatch(/not overpaid/);
    } finally {
      other.release();
    }
    const [{ credit, paid }] = (
      await admin.query(
        `SELECT (SELECT COALESCE(SUM("deltaMinor"),0) FROM student_credit_entry WHERE "studentId" = $1)::int AS credit,
                (SELECT COALESCE(SUM("amountMinor"),0) FROM payment_allocation WHERE "invoiceId" = $2)::int AS paid`,
        [PUPIL, INV],
      )
    ).rows;
    expect({ credit, paid }).toEqual({ credit: 5000, paid: 10000 });
  });
});
