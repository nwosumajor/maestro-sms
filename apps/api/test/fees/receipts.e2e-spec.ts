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
// Stage 6b — VOIDING, maker-checker:
//   9. void AND REISSUE: nothing changes on asking; the asker cannot approve;
//      approved, the old receipt is VOID (and says so publicly) and the payment
//      has a NEW receipt with the next number and a new code;
//  10. void ONLY: the payment is left with no receipt, a reallocation does not
//      quietly bring one back, and its PDF prints the old number stamped VOID;
//  11. refused: voiding a void receipt, and a second request while one waits;
//  12. an approval whose receipt changed since it was asked changes nothing;
//  13. the database allows exactly ISSUED -> VOID on the void columns, and
//      never back.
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
import { ReceiptService } from "../../src/fees/receipt.service";
import { allocatePayment } from "../../src/fees/net-paid";
import { pdfLines } from "../support/pdf-text";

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
  let receiptsSvc: ReceiptService;
  let workflow: WorkflowService;
  const APPROVER_ROLE = randomUUID();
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
    workflow = new WorkflowService(tenant as never, hooks, notifications as never, storage as never, audit);
    receiptsSvc = new ReceiptService(tenant as never, audit, workflow, hooks, notifications as never);
    // The second approver must hold fee.approve IN THE DATABASE: the request is
    // refused unless somebody other than the asker could decide it.
    const perm = await admin.query(`INSERT INTO permission (id,key) VALUES (gen_random_uuid(),'fee.approve') ON CONFLICT (key) DO UPDATE SET key=EXCLUDED.key RETURNING id`);
    await admin.query(`INSERT INTO role (id,name) VALUES ($1,$2)`, [APPROVER_ROLE, "rc-approver-" + APPROVER_ROLE.slice(0, 8)]);
    await admin.query(`INSERT INTO role_permission ("roleId","permissionId") VALUES ($1,$2)`, [APPROVER_ROLE, (perm.rows[0] as { id: string }).id]);
    await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, CHECKER, APPROVER_ROLE]);
    const allocation = new AllocationService(tenant as never, audit, workflow, hooks, notifications as never);
    const region = { forSchool: async () => ({ currency: "NGN", timezone: "Africa/Lagos", locale: "en-NG" }) } as never;
    fees = new FeesService(tenant as never, audit, notifications as never, { isConfigured: () => false } as never, region, allocation);
    feeOps = new FeeOpsService(tenant as never, audit, notifications as never, {} as never, fees);
    verify = new ReceiptVerifyService(tenant as never, audit, region);
  });

  afterAll(async () => {
    for (const id of [S, OTHER]) {
      for (const t of ["notification", "audit_log", "workflow_audit_log", "workflow_request", "receipt", "payment_allocation", "payment", "invoice", "document_sequence", "user_role"]) {
        await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [id]);
      }
      await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [id]);
      await admin.query(`DELETE FROM school WHERE id = $1`, [id]);
    }
    await admin.query(`DELETE FROM role_permission WHERE "roleId" = $1`, [APPROVER_ROLE]);
    await admin.query(`DELETE FROM role WHERE id = $1`, [APPROVER_ROLE]);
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

  // ---- stage 6b: voiding ----------------------------------------------------

  const receiptIdOf = async (paymentId: string, status = "ISSUED") =>
    ((await admin.query(`SELECT id FROM receipt WHERE "paymentId" = $1 AND status = $2`, [paymentId, status])).rows[0] as { id: string } | undefined)?.id;
  const approve = (requestId: string) => workflow.review(checker as never, requestId, "APPROVE");

  it("void and REISSUE: nothing on asking, not by the asker, then a new number and code — the old one says VOID", async () => {
    const before = await receiptsOf(first);
    const { requestId } = await receiptsSvc.requestVoid(bursar as never, (await receiptIdOf(first))!, { reason: "printed copy lost", reissue: true });
    expect(await receiptsOf(first)).toEqual(before); // nothing moved on asking
    await expect(workflow.review(bursar as never, requestId, "APPROVE")).rejects.toBeTruthy(); // not the asker
    await approve(requestId);
    const after = await receiptsOf(first);
    expect(after.map((r) => [r.number, r.status])).toEqual([
      [`RCT-${year}-000001`, "VOID"],
      [expect.stringMatching(new RegExp(`^RCT-${year}-0000\\d\\d$`)), "ISSUED"],
    ]);
    expect(after[1].number).not.toBe(after[0].number);
    expect(after[1].verificationCode).not.toBe(after[0].verificationCode);
    const old = (await admin.query(`SELECT "voidedById", "voidReason" FROM receipt WHERE number = $1 AND "schoolId" = $2`, [`RCT-${year}-000001`, S])).rows[0];
    expect(old).toEqual({ voidedById: CHECKER, voidReason: "printed copy lost" });
    // The family holding the OLD receipt is told it no longer stands; the new one checks out.
    await expect(verify.verify(SLUG, after[0].verificationCode)).resolves.toMatchObject({ status: "VOID", voidedAt: expect.any(Date) });
    await expect(verify.verify(SLUG, after[1].verificationCode)).resolves.toMatchObject({ status: "ISSUED", receiptNumber: after[1].number });
  });

  it("refuses to void a receipt that is already void, and a second request while one waits", async () => {
    await expect(receiptsSvc.requestVoid(bursar as never, (await receiptIdOf(first, "VOID"))!, { reason: "again", reissue: true })).rejects.toMatchObject({ status: 400 });
    const live = (await receiptIdOf(first))!;
    await receiptsSvc.requestVoid(bursar as never, live, { reason: "first ask", reissue: true });
    await expect(receiptsSvc.requestVoid(bursar as never, live, { reason: "second ask", reissue: false })).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/already waiting/),
    });
  });

  it("an approval whose receipt changed since it was asked changes nothing", async () => {
    const pending = (await admin.query(`SELECT id FROM workflow_request WHERE type = 'RECEIPT_VOID' AND state = 'PENDING_REVIEW' AND "schoolId" = $1`, [S])).rows[0] as { id: string };
    const live = (await receiptIdOf(first))!;
    // Meanwhile somebody else's decision voided it (as the owner, through the same rule).
    await admin.query(`UPDATE receipt SET status = 'VOID', "voidedAt" = now(), "voidReason" = 'elsewhere', "voidedById" = $2 WHERE id = $1`, [live, CHECKER]);
    const n = (await receiptsOf(first)).length;
    await expect(approve(pending.id)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/already been voided/) });
    expect((await receiptsOf(first)).length).toBe(n); // no replacement issued
    const state = (await admin.query(`SELECT state FROM workflow_request WHERE id = $1`, [pending.id])).rows[0] as { state: string };
    expect(state.state).toBe("PENDING_REVIEW"); // the approval rolled back with it
  });

  it("void ONLY: no receipt afterwards, a reallocation does not bring one back, and the PDF prints it VOID", async () => {
    const pay = (await fees.recordPayment(bursar as never, INV, { amountMinor: 5_000, method: "CASH" })) as { id: string };
    const [r] = await receiptsOf(pay.id);
    const { requestId } = await receiptsSvc.requestVoid(bursar as never, (await receiptIdOf(pay.id))!, { reason: "money handed back", reissue: false });
    await approve(requestId);
    expect((await receiptsOf(pay.id)).map((x) => x.status)).toEqual(["VOID"]);
    await tenant.runAsTenant({ schoolId: S, userId: BURSAR }, async (tx) => {
      const row = await tx.payment.findFirstOrThrow({ where: { id: pay.id } });
      const [a] = await tx.paymentAllocation.findMany({ where: { paymentId: pay.id } });
      await allocatePayment(tx, row, BURSAR, { lines: [{ invoiceId: INV, amountMinor: -a.amountMinor, reversesId: a.id }, { invoiceId: INV, amountMinor: a.amountMinor }] });
    });
    expect((await receiptsOf(pay.id)).map((x) => x.status)).toEqual(["VOID"]);
    const pdf = await feeOps.receiptPdf(bursar as never, pay.id);
    expect(pdf.filename).toBe(`${r.number}.pdf`);
    // Read the TEXT, not the bytes: pdfkit writes runs as hex inside TJ arrays.
    const text = pdfLines(pdf.buffer);
    expect(text).toMatch(/^VOID$/m);
    expect(text).toMatch(/This receipt no longer stands/);
  });

  it("lets the database change a receipt only from ISSUED to VOID, on the void columns, and never back", async () => {
    const c = await app.connect();
    const live = (await receiptIdOf(first))!;
    const voided = (await receiptIdOf(first, "VOID"))!;
    try {
      // The number, the payment, the code: no grant at all.
      await c.query("BEGIN");
      await c.query(`SELECT set_config('app.current_school_id', $1, true)`, [S]);
      await expect(c.query(`UPDATE receipt SET "verificationCode" = 'FORGEDFORGED' WHERE id = $1`, [live])).rejects.toMatchObject({ code: "42501" });
      await c.query("ROLLBACK");
      // Un-voiding: granted column, refused by the trigger.
      await c.query("BEGIN");
      await c.query(`SELECT set_config('app.current_school_id', $1, true)`, [S]);
      await expect(c.query(`UPDATE receipt SET status = 'ISSUED', "voidedAt" = NULL, "voidReason" = NULL, "voidedById" = NULL WHERE id = $1`, [voided])).rejects.toMatchObject({ code: "23514" });
      await c.query("ROLLBACK");
      // Another school cannot void ours: the row is invisible under its GUC.
      await c.query("BEGIN");
      await c.query(`SELECT set_config('app.current_school_id', $1, true)`, [OTHER]);
      const r = await c.query(`UPDATE receipt SET status = 'VOID', "voidedAt" = now(), "voidReason" = 'x', "voidedById" = $2 WHERE id = $1`, [live, CHECKER]);
      expect(r.rowCount).toBe(0);
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }
  });
});
