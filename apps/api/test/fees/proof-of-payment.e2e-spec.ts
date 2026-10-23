// =============================================================================
// Proof of payment on a payment keyed at the desk (finance stage 6c)
// =============================================================================
// A teller slip or transfer screenshot, for the second signature to look at.
// Real engine, real Postgres; storage is a double that holds the bytes a
// browser would have PUT, so the server's own read of them is what is tested:
//   1. the cashier who KEYED the payment attaches a real PNG — recorded with
//      the hash of the bytes READ, audited, the pending upload crossed off;
//   2. another cashier's payment, and a parent, get 404;
//   3. a key for another payment is refused; bytes that are not a PDF / JPEG /
//      PNG are refused and NOTHING is recorded;
//   4. the office opens it through an audited link; a parent gets 404;
//   5. the approver's queue counts it;
//   6. the app role can never edit or delete a piece of evidence.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "proof-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { createHash, randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { WorkflowService } from "../../src/workflow/workflow.service";
import { WorkflowHooksService } from "../../src/workflow/workflow-hooks.service";
import { FeesService } from "../../src/fees/fees.service";
import { AllocationService } from "../../src/fees/allocation.service";
import { PaymentEvidenceService } from "../../src/fees/payment-evidence.service";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

/** A real PNG: the 8-byte signature, then enough of an IHDR to be one. */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("0000000DIHDR-teller-slip", "latin1")]);

d("proof of payment (real Postgres)", () => {
  let admin: Pool;
  let app: Pool;
  let fees: FeesService;
  let evidence: PaymentEvidenceService;
  const S = randomUUID();
  const BURSAR = randomUUID();
  const CASHIER = randomUUID();
  const OTHER_CASHIER = randomUUID();
  const PARENT = randomUUID();
  const ADA = randomUUID();
  const INV = randomUUID();
  const notifications = {
    enqueueMany: jest.fn(async () => ({ created: 0, failed: 0 })),
    notifyPermissionHolders: jest.fn(async () => 0),
    enqueue: jest.fn(async () => ({})),
  };
  const bursar = { schoolId: S, userId: BURSAR, roles: ["bursar"], permissions: ["fee.read", "fee.manage", "fee.approve"] };
  const cashier = { schoolId: S, userId: CASHIER, roles: ["cashier"], permissions: ["fee.read", "fee.payment.record"] };
  const otherCashier = { schoolId: S, userId: OTHER_CASHIER, roles: ["cashier"], permissions: ["fee.read", "fee.payment.record"] };
  const parent = { schoolId: S, userId: PARENT, roles: ["parent"], permissions: ["fee.read"] };
  /** What a browser PUT, by key. */
  const bucket = new Map<string, Buffer>();
  const storage = {
    presignUpload: jest.fn(async ({ key }: { key: string }) => ({ url: `put:${key}` })),
    presignDownload: jest.fn(async ({ key }: { key: string }) => ({ url: `get:${key}` })),
    download: jest.fn(async (key: string) => bucket.get(key) ?? null),
    // A bucket: what the server writes is there, what it deletes is gone — the
    // seal (F73) moves the checked bytes to a key no upload link can reach.
    upload: jest.fn(async ({ key, body }: { key: string; body: Buffer }) => void bucket.set(key, body)),
    delete: jest.fn(async (key: string) => void bucket.delete(key)),
  };
  let paymentId = "";

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    app = new Pool({ connectionString: APP_URL });
    await admin.query(`INSERT INTO school (id,name,slug,status,currency,"updatedAt") VALUES ($1,'Proof',$2,'ACTIVE','NGN',now())`, [S, "proof-" + S.slice(0, 8)]);
    for (const [u, n] of [[BURSAR, "Bursar"], [CASHIER, "Cashier"], [OTHER_CASHIER, "Other Cashier"], [PARENT, "Parent"], [ADA, "Ada"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, S, `${u}@proof.test`, n]);
    }
    await admin.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","issuedAt","updatedAt")
       VALUES ($1,$2,$3,'PROOF-1','ISSUED','NGN',500000,'2027-01-10'::date,$4,now(),now())`,
      [INV, S, ADA, BURSAR],
    );
    const tenant = new PrismaTenantService();
    const audit = new AuditLogService();
    const hooks = new WorkflowHooksService();
    const workflow = new WorkflowService(tenant as never, hooks, notifications as never, storage as never, audit);
    const allocation = new AllocationService(tenant as never, audit, workflow, hooks, notifications as never);
    const region = { forSchool: async () => ({ currency: "NGN", timezone: "Africa/Lagos", locale: "en-NG" }) } as never;
    fees = new FeesService(tenant as never, audit, notifications as never, { isConfigured: () => false } as never, region, allocation);
    evidence = new PaymentEvidenceService(tenant as never, audit, storage as never);
    // A cashier's payment always waits for a second signature — the case this is for.
    paymentId = ((await fees.recordPayment(cashier as never, INV, { amountMinor: 50_000, method: "BANK_TRANSFER", reference: "TELLER-9" })) as { id: string }).id;
  });

  afterAll(async () => {
    for (const t of ["notification", "audit_log", "pending_upload", "payment_evidence", "payment", "invoice"]) await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM school WHERE id = $1`, [S]);
    await app.end();
    await admin.end();
    await prisma.$disconnect();
  });

  it("records a real PNG from the cashier who keyed it — the hash READ, audited, the pending upload crossed off", async () => {
    const { key } = await evidence.presign(cashier as never, paymentId, { fileName: "slip.png", contentType: "image/png", sizeBytes: PNG.length });
    expect(key.startsWith(`payments/${S}/${paymentId}/`)).toBe(true);
    expect((await admin.query(`SELECT count(*)::int AS n FROM pending_upload WHERE "fileKey" = $1`, [key])).rows[0].n).toBe(1);
    bucket.set(key, PNG);
    const list = await evidence.confirm(cashier as never, paymentId, { key, fileName: "slip.png" });
    expect(list).toEqual([expect.objectContaining({ fileName: "slip.png", contentType: "image/png", sizeBytes: PNG.length, uploadedByName: "Cashier" })]);
    // The row names the SEALED copy (F73), never the key the upload link can still write.
    const row = (await admin.query(`SELECT sha256 FROM payment_evidence WHERE "fileKey" = $1`, [`${key}.sealed`])).rows[0];
    expect(row.sha256).toBe(createHash("sha256").update(PNG).digest("hex"));
    expect((await admin.query(`SELECT count(*)::int AS n FROM pending_upload WHERE "fileKey" = $1`, [key])).rows[0].n).toBe(0);
    const a = await admin.query(`SELECT metadata FROM audit_log WHERE "schoolId" = $1 AND action = 'fee.payment.evidence'`, [S]);
    expect(a.rows[0].metadata).toMatchObject({ sha256: row.sha256, contentType: "image/png" });
  });

  it("gives another cashier's payment, and a parent, a 404", async () => {
    const args = { fileName: "x.png", contentType: "image/png", sizeBytes: 10 };
    await expect(evidence.presign(otherCashier as never, paymentId, args)).rejects.toMatchObject({ status: 404 });
    await expect(evidence.presign(parent as never, paymentId, args)).rejects.toMatchObject({ status: 404 });
  });

  it("refuses a key for another payment, and bytes that are not a PDF / JPEG / PNG — recording nothing", async () => {
    await expect(evidence.confirm(cashier as never, paymentId, { key: `payments/${S}/${randomUUID()}/1_x.png`, fileName: "x.png" })).rejects.toMatchObject({ status: 400 });
    const { key } = await evidence.presign(cashier as never, paymentId, { fileName: "slip.png", contentType: "image/png", sizeBytes: 20 });
    bucket.set(key, Buffer.from("<html><script>alert(1)</script></html>")); // claimed a PNG; is not one
    await expect(evidence.confirm(cashier as never, paymentId, { key, fileName: "slip.png" })).rejects.toBeTruthy();
    expect((await admin.query(`SELECT count(*)::int AS n FROM payment_evidence WHERE "fileKey" = $1`, [key])).rows[0].n).toBe(0);
  });

  it("opens through an audited link for the office; a parent gets 404", async () => {
    const [{ id }] = (await admin.query(`SELECT id FROM payment_evidence WHERE "paymentId" = $1`, [paymentId])).rows as Array<{ id: string }>;
    await expect(evidence.open(bursar as never, paymentId, id)).resolves.toEqual({ url: expect.stringMatching(/^get:payments\//) });
    expect((await admin.query(`SELECT count(*)::int AS n FROM audit_log WHERE "schoolId" = $1 AND action = 'fee.payment.evidence.read'`, [S])).rows[0].n).toBe(1);
    await expect(evidence.open(parent as never, paymentId, id)).rejects.toMatchObject({ status: 404 });
  });

  it("counts it in the approver's queue", async () => {
    const queue = await fees.listPendingPayments(bursar as never);
    expect(queue.items.find((i) => i.id === paymentId)).toMatchObject({ evidenceCount: 1, reference: "TELLER-9" });
  });

  it("never lets the app role edit or delete a piece of evidence", async () => {
    const c = await app.connect();
    try {
      for (const sql of [`UPDATE payment_evidence SET "fileName" = 'x' WHERE "paymentId" = $1`, `DELETE FROM payment_evidence WHERE "paymentId" = $1`]) {
        await c.query("BEGIN");
        await c.query(`SELECT set_config('app.current_school_id', $1, true)`, [S]);
        await expect(c.query(sql, [paymentId])).rejects.toMatchObject({ code: "42501" });
        await c.query("ROLLBACK");
      }
    } finally {
      c.release();
    }
  });
});
