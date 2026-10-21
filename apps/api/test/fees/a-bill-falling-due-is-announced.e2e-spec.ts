// =============================================================================
// Stage 8e — the notices a family was missing
// =============================================================================
// Real Postgres, through FeesService:
//   1. "due soon": the open bills falling due in the next few days of the
//      SCHOOL's calendar, once per bill, never one already paid off, and a
//      pupil with no guardian counted as unreachable — not marked done;
//   2. a payment held for a second signature tells the family it is being
//      confirmed (PAYMENT_PENDING), and rejecting it tells them it was not
//      accepted (PAYMENT_FAILED) — the balance never said "paid" in between.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "due-soon-e2e-secret-0123456789abcdef0123";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { DUE_SOON_DAYS, FeesService } from "../../src/fees/fees.service";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("the notices a family was missing (real Postgres)", () => {
  let admin: Pool;
  let fees: FeesService;
  const S = randomUUID();
  const MUM = randomUUID();
  const ADA = randomUUID();
  const ORPHAN = randomUUID();
  const BURSAR = randomUUID();
  const bursar = { schoolId: S, userId: BURSAR, roles: ["bursar"], permissions: ["fee.read", "fee.manage", "fee.approve"] };
  const system = { schoolId: S, userId: "00000000-0000-0000-0000-000000000000", roles: [], permissions: [] };
  const sent: Array<{ to: string[]; type: string; body: string }> = [];
  // The school's own calendar day — the same reading the service makes.
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Lagos" }).format(new Date());
  const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
  const ids: Record<string, string> = {};

  const bill = async (ref: string, student: string, total: number, dueOn: string, status = "ISSUED") => {
    const id = randomUUID();
    ids[ref] = id;
    await admin.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","issuedAt","updatedAt")
       VALUES ($1,$2,$3,$4,$5,'NGN',$6,$7::date,$8,now(),now())`,
      [id, S, student, ref, status, total, dueOn, BURSAR],
    );
    return id;
  };

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    // A threshold of 1 kobo: every payment is held for a second signature.
    await admin.query(
      `INSERT INTO school (id,name,slug,status,currency,timezone,"paymentApprovalThresholdMinor","updatedAt") VALUES ($1,'Due soon',$2,'ACTIVE','NGN','Africa/Lagos',1,now())`,
      [S, "ds-" + S.slice(0, 8)],
    );
    for (const [u, n] of [[MUM, "Mrs Ade"], [ADA, "Ada Ade"], [ORPHAN, "No Guardian"], [BURSAR, "Bursar"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, S, `${u}@ds.test`, n]);
    }
    await admin.query(`INSERT INTO parent_child (id,"schoolId","parentId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, MUM, ADA]);
    await bill("DS-SOON", ADA, 10_000, day(2));
    await bill("DS-LATER", ADA, 10_000, day(DUE_SOON_DAYS + 2));
    await bill("DS-TODAY", ADA, 10_000, day(0));
    await bill("DS-CANCELLED", ADA, 10_000, day(1), "CANCELLED");
    await bill("DS-ORPHAN", ORPHAN, 10_000, day(1));
    await bill("DS-OVERDUE", ADA, 10_000, day(-3));
    // Paid off before it falls due: owes nothing, so is not chased.
    const paidOff = await bill("DS-PAID-OFF", ADA, 5_000, day(1), "PARTIALLY_PAID");
    const pay = randomUUID();
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      await c.query(`INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,"recordedById",status) VALUES ($1,$2,$3,5000,'CASH',$4,'POSTED')`, [pay, S, paidOff, BURSAR]);
      await c.query(`INSERT INTO payment_allocation (id,"schoolId","paymentId","invoiceId","amountMinor","allocatedById") VALUES ($1,$2,$3,$4,5000,$5)`, [randomUUID(), S, pay, paidOff, BURSAR]);
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    const notifications = {
      enqueue: async () => ({}),
      enqueueMany: async (_c: unknown, to: string[], n: { type: string; body: string }) => {
        sent.push({ to, type: n.type, body: n.body });
        return { created: to.length, failed: 0 };
      },
      notifyPermissionHolders: async () => 0,
    };
    const region = { forSchool: async () => ({ currency: "NGN", timezone: "Africa/Lagos", locale: "en-NG" }) };
    fees = new FeesService(new PrismaTenantService() as never, new AuditLogService(), notifications as never, { isConfigured: () => false } as never, region as never, {} as never);
  });

  afterAll(async () => {
    for (const t of ["audit_log", "payment_allocation", "receipt", "payment", "invoice_line_item", "invoice", "parent_child"]) {
      await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [S]);
    }
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM school WHERE id = $1`, [S]);
    await admin.end();
    await prisma.$disconnect();
  });

  describe("due soon", () => {
    it("tells the family about the open bill falling due in the window — and only that one", async () => {
      sent.length = 0;
      const r = await fees.sendDueSoonNotices(system as never);
      // DS-SOON told; DS-ORPHAN has nobody to tell; DS-LATER too early,
      // DS-TODAY is the overdue reminder's from tomorrow, DS-CANCELLED and
      // DS-PAID-OFF owe nothing.
      expect(r).toMatchObject({ reminded: 1, unreachable: 1, backlog: 0 });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ to: [MUM], type: "INVOICE_DUE_SOON" });
      expect(sent[0].body).toContain("DS-SOON");
    });

    it("is sent once per bill — and the pupil nobody could be told about stays reported, not marked done", async () => {
      sent.length = 0;
      const r = await fees.sendDueSoonNotices(system as never);
      expect(r).toMatchObject({ reminded: 0, unreachable: 1 });
      expect(sent).toHaveLength(0);
      const stamped = await admin.query(`SELECT reference FROM invoice WHERE "schoolId" = $1 AND "dueSoonNotifiedAt" IS NOT NULL`, [S]);
      expect(stamped.rows.map((x) => x.reference)).toEqual(["DS-SOON"]);
    });
  });

  describe("the overdue reminder, through its real SQL", () => {
    it("chases the bill past its due day on the SCHOOL's calendar — not the one due today — and stamps it", async () => {
      sent.length = 0;
      const r = await fees.sendFeeReminders(system as never, { overdueOnly: true });
      expect(r).toMatchObject({ reminded: 1, unreachable: 0, backlog: 0 });
      expect(sent.map((x) => x.body).join(" ")).toContain("DS-OVERDUE");
      expect(sent.map((x) => x.body).join(" ")).not.toContain("DS-TODAY");
      const stamped = await admin.query(`SELECT reference FROM invoice WHERE "schoolId" = $1 AND "lastRemindedAt" IS NOT NULL`, [S]);
      expect(stamped.rows.map((x) => x.reference)).toEqual(["DS-OVERDUE"]);
    });
  });

  describe("a payment held, then rejected", () => {
    let paymentId = "";
    it("held for a second signature: the family is told it is being confirmed, not that it is paid", async () => {
      sent.length = 0;
      const pay = (await fees.recordPayment(bursar as never, ids["DS-LATER"], { amountMinor: 4_000, method: "CASH", reference: "TELLER-9" })) as { id: string; status: string };
      paymentId = pay.id;
      expect(pay.status).toBe("PENDING_APPROVAL");
      expect(sent.map((x) => x.type)).toEqual(["PAYMENT_PENDING"]);
      expect(sent[0].to.sort()).toEqual([ADA, MUM].sort());
      expect(sent[0].body).toMatch(/being confirmed/);
      expect(sent[0].body).not.toMatch(/fully paid|receipt —/i);
    });

    it("rejected: the family is told it was not accepted and is not on the balance", async () => {
      sent.length = 0;
      await fees.rejectPayment(bursar as never, paymentId);
      expect(sent.map((x) => x.type)).toEqual(["PAYMENT_FAILED"]);
      expect(sent[0].body).toMatch(/not accepted/);
      expect(sent[0].body).toContain("DS-LATER");
    });
  });
});
