// =============================================================================
// Receipts — a stored document, issued once, checkable by a stranger (6a)
// =============================================================================
// Finance stage 6a, real engine, real Postgres. A receipt used to be a number
// derived at render time: the PDF took it from `createdAt` and the journal CSV
// from `paidAt`, so a backdated payment carried two different numbers. Drives:
//   1. a posted payment gets ONE receipt, numbered from the school's own
//      RECEIPT sequence, from the writer every posting goes through;
//   2. the next payment takes the next number;
//   3. re-entering that writer for the same payment (a reallocation does)
//      issues nothing new;
//   4. money that is NOT received — a refund — gets no receipt;
//   5. a payment awaiting approval has none until it is approved;
//   6. the PDF and the journal print the SAME stored number, for a payment
//      backdated to a different day;
//   7. the public check answers for its own school's slug and code, and gives
//      one 404 for another school's slug, an unknown code and a mangled one;
//   8. the app role cannot edit or delete a receipt.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "receipts-e2e-secret-0123456789abcdef";
process.env.PUBLIC_WEB_URL = process.env.PUBLIC_WEB_URL || "https://school.example";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { WorkflowService } from "../../src/workflow/workflow.service";
import { WorkflowHooksService } from "../../src/workflow/workflow-hooks.service";
import { FeesService } from "../../src/fees/fees.service";
import { FeeOpsService } from "../../src/fees/fee-ops.service";
import { AllocationService } from "../../src/fees/allocation.service";
import { ReceiptVerifyService } from "../../src/fees/receipt-verify.service";
import { allocatePayment } from "../../src/fees/net-paid";

jest.setTimeout(180_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("receipts: stored, numbered, issued once, checkable (real Postgres)", () => {
  let admin: Pool;
  let app: Pool;
  let fees: FeesService;
  let feeOps: FeeOpsService;
  let verify: ReceiptVerifyService;
  let tenant: PrismaTenantService;
  const S = randomUUID();
  const OTHER = randomUUID();
  const SLUG = "rc-" + S.slice(0, 8);
  const OTHER_SLUG = "rc-" + OTHER.slice(0, 8);
  const BURSAR = randomUUID();
  const CHECKER = randomUUID();
  const CASHIER = randomUUID();
  const ADA = randomUUID();
  const INV = randomUUID();
  const notifications = {
    enqueueMany: jest.fn(async () => ({ created: 0, failed: 0 })),
    notifyPermissionHolders: jest.fn(async () => 0),
    enqueue: jest.fn(async () => ({})),
  };
  const bursar = { schoolId: S, userId: BURSAR, roles: ["bursar"], permissions: ["fee.read", "fee.manage", "fee.approve"] };
  const checker = { schoolId: S, userId: CHECKER, roles: ["bursar"], permissions: ["fee.read", "fee.manage", "fee.approve"] };
  const cashier = { schoolId: S, userId: CASHIER, roles: ["cashier"], permissions: ["fee.read", "fee.payment.record"] };
  const year = new Date().getUTCFullYear();

  const receiptsOf = async (paymentId: string) =>
    (await admin.query(`SELECT number, status, "verificationCode" FROM receipt WHERE "paymentId" = $1 ORDER BY "issuedAt"`, [paymentId]))
      .rows as Array<{ number: string; status: string; verificationCode: string }>;

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    app = new Pool({ connectionString: APP_URL });
    for (const [id, slug] of [[S, SLUG], [OTHER, OTHER_SLUG]]) {
      await admin.query(
        `INSERT INTO school (id,name,slug,status,currency,"paymentApprovalThresholdMinor","updatedAt") VALUES ($1,$2,$3,'ACTIVE','NGN',100000000,now())`,
        [id, `Receipts ${slug}`, slug],
      );
    }
    for (const [u, n] of [[BURSAR, "Bursar"], [CHECKER, "Checker"], [CASHIER, "Cashier"], [ADA, "Ada Obi"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, S, `${u}@rc.test`, n]);
    }
    await admin.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","issuedAt","updatedAt")
       VALUES ($1,$2,$3,'RC-INV-1','ISSUED','NGN',500000,'2027-01-10'::date,$4,now(),now())`,
      [INV, S, ADA, BURSAR],
    );

    tenant = new PrismaTenantService();
    const audit = new AuditLogService();
    const hooks = new WorkflowHooksService();
    const storage = { download: async () => null, presignUpload: async () => ({ url: "" }), presignDownload: async () => ({ url: "" }), delete: async () => undefined };
    const workflow = new WorkflowService(tenant as never, hooks, notifications as never, storage as never, audit);
    const allocation = new AllocationService(tenant as never, audit, workflow, hooks, notifications as never);
    const region = { forSchool: async () => ({ currency: "NGN", timezone: "Africa/Lagos", locale: "en-NG" }) } as never;
    fees = new FeesService(tenant as never, audit, notifications as never, { isConfigured: () => false } as never, region, allocation);
    feeOps = new FeeOpsService(tenant as never, audit, notifications as never, {} as never, fees);
    verify = new ReceiptVerifyService(tenant as never, audit, region);
  });

  afterAll(async () => {
    for (const id of [S, OTHER]) {
      for (const t of ["notification", "audit_log", "receipt", "payment_allocation", "payment", "invoice", "document_sequence"]) {
        await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [id]);
      }
      await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [id]);
      await admin.query(`DELETE FROM school WHERE id = $1`, [id]);
    }
    await app.end();
    await admin.end();
    await prisma.$disconnect();
  });

  let first = "";
  let firstCode = "";

  it("issues ONE receipt when a payment posts, from the school's own sequence", async () => {
    const pay = await fees.recordPayment(bursar as never, INV, { amountMinor: 100_000, method: "CASH" });
    first = (pay as { id: string }).id;
    const rs = await receiptsOf(first);
    expect(rs).toHaveLength(1);
    expect(rs[0]).toMatchObject({ number: `RCT-${year}-000001`, status: "ISSUED" });
    expect(rs[0].verificationCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{12}$/);
    firstCode = rs[0].verificationCode;
  });

  it("gives the next payment the next number", async () => {
    const pay = await fees.recordPayment(bursar as never, INV, { amountMinor: 50_000, method: "BANK_TRANSFER", reference: "TRF-1" });
    expect((await receiptsOf((pay as { id: string }).id)).map((r) => r.number)).toEqual([`RCT-${year}-000002`]);
  });

  it("issues nothing new when the one writer runs again for the same payment (a reallocation does)", async () => {
    await tenant.runAsTenant({ schoolId: S, userId: BURSAR }, async (tx) => {
      const pay = await tx.payment.findFirstOrThrow({ where: { id: first } });
      // A reversal and a re-allocation of the same amount, net zero — what a move writes.
      const [row] = await tx.paymentAllocation.findMany({ where: { paymentId: first } });
      await allocatePayment(tx, pay, BURSAR, {
        lines: [{ invoiceId: INV, amountMinor: -row.amountMinor, reversesId: row.id }, { invoiceId: INV, amountMinor: row.amountMinor }],
      });
    });
    expect(await receiptsOf(first)).toHaveLength(1);
  });

  it("gives a REFUND no receipt — it is not money received", async () => {
    const refund = randomUUID();
    await tenant.runAsTenant({ schoolId: S, userId: BURSAR }, async (tx) => {
      await tx.payment.create({
        data: { id: refund, schoolId: S, invoiceId: INV, amountMinor: 10_000, method: "CASH", kind: "REFUND", status: "POSTED", recordedById: BURSAR },
      });
      await allocatePayment(tx, { id: refund, schoolId: S, invoiceId: INV, amountMinor: 10_000, kind: "REFUND" }, BURSAR);
    });
    expect(await receiptsOf(refund)).toEqual([]);
  });

  it("issues none while a payment waits for approval — and one when it is approved", async () => {
    const pay = (await fees.recordPayment(cashier as never, INV, { amountMinor: 20_000, method: "CASH" })) as { id: string; status: string };
    expect(pay.status).toBe("PENDING_APPROVAL");
    expect(await receiptsOf(pay.id)).toEqual([]);
    await fees.approvePayment(checker as never, pay.id);
    expect((await receiptsOf(pay.id)).map((r) => r.number)).toEqual([`RCT-${year}-000003`]);
  });

  it("prints the SAME stored number on the PDF and in the journal — for a payment backdated to another day", async () => {
    // The defect this replaces: the PDF derived the number from createdAt, the
    // journal from paidAt, so these two disagreed for exactly this payment.
    const pay = (await fees.recordPayment(bursar as never, INV, { amountMinor: 30_000, method: "CASH", paidAt: "2026-01-15" })) as { id: string };
    const [r] = await receiptsOf(pay.id);
    const pdf = await feeOps.receiptPdf(bursar as never, pay.id);
    expect(pdf.filename).toBe(`${r.number}.pdf`);
    const { csv } = await feeOps.journalCsv(bursar as never, "2026-01-01", "2026-01-31");
    const lines = csv.split("\n").filter((l) => l.includes("RC-INV-1"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(r.number);
  });

  it("answers the public check for its own school's slug and code — with what the receipt carries", async () => {
    const v = await verify.verify(SLUG, firstCode.replace(/(.{4})(?=.)/g, "$1-").toLowerCase());
    expect(v).toMatchObject({
      receiptNumber: `RCT-${year}-000001`,
      status: "ISSUED",
      amountMinor: 100_000,
      currency: "NGN",
      method: "CASH",
      invoiceReference: "RC-INV-1",
      studentName: "Ada Obi",
    });
    // Nothing the receipt does not carry.
    expect(Object.keys(v).sort()).toEqual(
      ["amountMinor", "currency", "invoiceReference", "issuedAt", "method", "paidAt", "receiptNumber", "schoolLocale", "schoolName", "schoolTimezone", "status", "studentName", "voidedAt"].sort(),
    );
  });

  it("gives ONE 404 for another school's slug, an unknown code and a mangled one", async () => {
    for (const [slug, code] of [[OTHER_SLUG, firstCode], [SLUG, "ABCDEFGHJKMN"], [SLUG, "short"], ["no-such-school", firstCode]]) {
      await expect(verify.verify(slug, code)).rejects.toMatchObject({ status: 404, message: "No receipt matches that code" });
    }
  });

  it("refuses the app role any edit or delete of a receipt", async () => {
    const c = await app.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SELECT set_config('app.current_school_id', $1, true)`, [S]);
      await expect(c.query(`UPDATE receipt SET number = 'FORGED' WHERE "paymentId" = $1`, [first])).rejects.toMatchObject({ code: "42501" });
      await c.query("ROLLBACK");
      await c.query("BEGIN");
      await c.query(`SELECT set_config('app.current_school_id', $1, true)`, [S]);
      await expect(c.query(`DELETE FROM receipt WHERE "paymentId" = $1`, [first])).rejects.toMatchObject({ code: "42501" });
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }
  });
});
