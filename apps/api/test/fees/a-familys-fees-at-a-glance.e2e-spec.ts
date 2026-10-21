// =============================================================================
// A family's fees at a glance (finance stage 8a)
// =============================================================================
// Real Postgres, through the route's own controller and the family overview:
//   1. "paid" is the sum of an invoice's ALLOCATIONS — a payment spread across
//      two bills, naming only the first, pays both (the family page used to
//      read it from the payments, so the second bill looked unpaid);
//   2. per CURRENCY — a dollar bill is its own figure, never added to naira;
//   3. late, not yet due, awaiting approval, paid lately and credit are each
//      their own figure; the next bill due is the soonest not yet late;
//   4. the family page and the fees page say the same thing;
//   5. a guardian sees only their own children; a pupil only themself; the
//      finance office, which has no children here, an empty list.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "family-fees-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { FamilyFeesController } from "../../src/fees/family-fees.controller";
import { ParentService } from "../../src/parent/parent.service";
import { FeesService } from "../../src/fees/fees.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("a family's fees at a glance (real Postgres)", () => {
  let admin: Pool;
  let controller: FamilyFeesController;
  let parents: ParentService;
  let fees: FeesService;
  let dueToday = "";
  let tuition = "";
  const S = randomUUID();
  const MUM = randomUUID();
  const OTHER_PARENT = randomUUID();
  const ADA = randomUUID();
  const BEN = randomUUID();
  const STRANGER = randomUUID();
  const BURSAR = randomUUID();
  const FORM_TEACHER = randomUUID();
  const OTHER_TEACHER = randomUUID();
  const LEAVER = randomUUID();
  const KLASS = randomUUID();
  const formTeacher = { schoolId: S, userId: FORM_TEACHER, roles: ["teacher"], permissions: ["fee.status.read"] };
  const otherTeacher = { schoolId: S, userId: OTHER_TEACHER, roles: ["teacher"], permissions: ["fee.status.read"] };
  const mum = { schoolId: S, userId: MUM, roles: ["parent"], permissions: ["fee.read", "family.read"] };
  const ada = { schoolId: S, userId: ADA, roles: ["student"], permissions: ["fee.read"] };
  const bursar = { schoolId: S, userId: BURSAR, roles: ["bursar"], permissions: ["fee.read"] };
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

  const bill = async (student: string, ref: string, currency: string, total: number, dueOn: string, status = "ISSUED") => {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","issuedAt","updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,$9,now(),now())`,
      [id, S, student, ref, status, currency, total, dueOn, BURSAR],
    );
    return id;
  };
  /** A POSTED payment named against `named`, allocated as `lines` says. */
  const paid = async (named: string, lines: Array<[string, number]>, status = "POSTED") => {
    const id = randomUUID();
    const amount = lines.reduce((n, [, a]) => n + a, 0);
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      await c.query(`INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,reference,"recordedById",status) VALUES ($1,$2,$3,$4,'CARD',$5,$6,$7)`, [id, S, named, amount, "FF-" + id.slice(0, 8), BURSAR, status]);
      if (status === "POSTED") {
        for (const [inv, a] of lines) await c.query(`INSERT INTO payment_allocation (id,"schoolId","paymentId","invoiceId","amountMinor","allocatedById") VALUES ($1,$2,$3,$4,$5,$6)`, [randomUUID(), S, id, inv, a, BURSAR]);
      }
      await c.query("COMMIT");
    } finally {
      c.release();
    }
  };

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    await admin.query(`INSERT INTO school (id,name,slug,status,currency,timezone,"updatedAt") VALUES ($1,'Family fees',$2,'ACTIVE','NGN','Africa/Lagos',now())`, [S, "ff-" + S.slice(0, 8)]);
    for (const [u, n] of [[MUM, "Mrs Obi"], [OTHER_PARENT, "Mr Eze"], [ADA, "Ada Obi"], [BEN, "Ben Obi"], [STRANGER, "Chidi Eze"], [BURSAR, "Bursar"], [FORM_TEACHER, "Mr Form"], [OTHER_TEACHER, "Ms Subject"], [LEAVER, "Gone Pupil"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, S, `${u}@ff.test`, n]);
    }
    for (const [p, c] of [[MUM, ADA], [MUM, BEN], [OTHER_PARENT, STRANGER]]) {
      await admin.query(`INSERT INTO parent_child (id,"schoolId","parentId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, p, c]);
    }
    // Ada: two naira bills, one payment spread across both, naming only the first.
    tuition = await bill(ADA, "INV-T", "NGN", 100_000, day(-30), "PARTIALLY_PAID");
    const books = await bill(ADA, "INV-B", "NGN", 40_000, day(10), "PARTIALLY_PAID");
    await paid(tuition, [[tuition, 60_000], [books, 30_000]]);
    // A later bill, not yet due; and money recorded against it awaiting approval.
    const trip = await bill(ADA, "INV-X", "NGN", 25_000, day(40));
    await paid(trip, [[trip, 5_000]], "PENDING_APPROVAL");
    // A dollar bill, never added to the naira figure.
    await bill(ADA, "INV-USD", "USD", 2_000, day(5));
    // Credit held, in naira (a legacy NULL row counts as the school's currency).
    await admin.query(`INSERT INTO student_credit_entry (id,"schoolId","studentId","deltaMinor",reason,currency,reference) VALUES ($1,$2,$3,7000,'OVERPAYMENT',NULL,'cr-1')`, [randomUUID(), S, ADA]);
    // Ben's bill is due TODAY, by the school's calendar: owed, not late.
    dueToday = await bill(BEN, "INV-TODAY", "NGN", 3_000, new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Lagos" }).format(new Date()));
    // The stranger's child owes a lot — nobody else may see it.
    await bill(STRANGER, "INV-S", "NGN", 999_000, day(-5));

    // A form class: Ada (overdue), Ben (due today — not overdue), the
    // stranger's child (overdue), and a pupil who has LEFT (overdue, off roll).
    await admin.query(`INSERT INTO class (id,"schoolId",name,"supervisorId","updatedAt") VALUES ($1,$2,'JSS 1A',$3,now())`, [KLASS, S, FORM_TEACHER]);
    for (const [st, status] of [[ADA, "ACTIVE"], [BEN, "ACTIVE"], [STRANGER, "ACTIVE"], [LEAVER, "COMPLETED"]]) {
      await admin.query(`INSERT INTO enrollment (id,"schoolId","classId","studentId",status) VALUES ($1,$2,$3,$4,$5)`, [randomUUID(), S, KLASS, st, status]);
    }
    await bill(LEAVER, "INV-L", "NGN", 9_000, day(-20));

    const tenant = new PrismaTenantService();
    controller = new FamilyFeesController(tenant as never, new AuditLogService());
    parents = new ParentService(tenant as never, { record: async () => undefined } as never);
    const quiet = { enqueue: async () => ({}), enqueueMany: async () => ({ created: 0, failed: 0 }), notifyPermissionHolders: async () => 0 };
    const region = { forSchool: async () => ({ currency: "NGN", timezone: "Africa/Lagos", locale: "en-NG" }) };
    fees = new FeesService(tenant as never, new AuditLogService(), quiet as never, { isConfigured: () => false } as never, region as never, {} as never);
  });

  afterAll(async () => {
    for (const t of ["student_credit_entry", "payment_allocation", "payment", "invoice", "parent_child", "enrollment", "class", "audit_log"]) {
      await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [S]);
    }
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM school WHERE id = $1`, [S]);
    await admin.end();
    await prisma.$disconnect();
  });

  it("reads paid from allocations, per currency, with late, due, pending, paid lately and credit apart", async () => {
    const rows = await controller.summary(mum as never);
    expect(rows.map((r) => r.studentName)).toEqual(["Ada Obi", "Ben Obi"]);
    const [a, b] = rows;
    const ngn = a.currencies.find((c) => c.currency === "NGN")!;
    // Tuition 100,000 − 60,000 = 40,000 late; books 40,000 − 30,000 = 10,000
    // (the spread payment PAID it); trip 25,000 − 5,000 pending = 20,000.
    expect(ngn).toMatchObject({
      outstandingMinor: 70_000,
      overdueMinor: 40_000,
      notYetDueMinor: 30_000,
      pendingMinor: 5_000,
      paidRecentlyMinor: 90_000,
      creditMinor: 7_000,
      openInvoices: 3,
      overdueInvoices: 1,
      nextDue: { reference: "INV-B", outstandingMinor: 10_000, dueOn: day(10) },
    });
    expect(a.currencies.find((c) => c.currency === "USD")).toMatchObject({ outstandingMinor: 2_000, overdueMinor: 0, creditMinor: 0 });
    expect(b.currencies).toEqual([expect.objectContaining({ currency: "NGN", outstandingMinor: 3_000, overdueMinor: 0, overdueInvoices: 0, nextDue: expect.objectContaining({ reference: "INV-TODAY" }) })]);
  });

  it("the invoice summary counts overdue bills by the same day the cards do", async () => {
    const cards = await controller.summary(mum as never);
    const late = cards.flatMap((c) => c.currencies).reduce((n, c) => n + c.overdueInvoices, 0);
    const summary = await fees.invoiceSummary(mum as never);
    expect(late).toBe(1);
    expect(summary.overdueCount).toBe(late);
    // And the invoice page's own flag, by the same day.
    expect((await fees.getInvoice(mum as never, dueToday)).overdue).toBe(false);
    expect((await fees.getInvoice(mum as never, tuition)).overdue).toBe(true);
  });

  it("says the same on the family page", async () => {
    const overview = await parents.getFamilyOverview(mum as never);
    const fees = await controller.summary(mum as never);
    for (const child of overview.children) {
      expect(child.fees.currencies).toEqual(fees.find((f) => f.studentId === child.studentId)!.currencies);
    }
  });

  it("lists a child's open bills to pay at once — the guardian's own child or the pupil themself, 404 otherwise", async () => {
    const b = await controller.bills(mum as never, ADA);
    // Oldest due first; what a checkout charges is total less paid (books 10,000).
    expect(b.bills.map((x) => [x.reference, x.toPayMinor])).toEqual([["INV-T", 40_000], ["INV-USD", 2_000], ["INV-B", 10_000], ["INV-X", 25_000]]);
    expect(b.bills.find((x) => x.reference === "INV-X")).toMatchObject({ pendingMinor: 5_000 });
    expect((await controller.bills(ada as never, ADA)).studentId).toBe(ADA);
    await expect(controller.bills(mum as never, STRANGER)).rejects.toMatchObject({ status: 404 });
    await expect(controller.bills(ada as never, BEN)).rejects.toMatchObject({ status: 404 });
    await expect(controller.bills(bursar as never, ADA)).rejects.toMatchObject({ status: 404 });
  });

  it("shows a guardian only their own children, a pupil only themself, the office nothing", async () => {
    const mine = await controller.summary(mum as never);
    expect(mine.map((r) => r.studentId)).not.toContain(STRANGER);
    expect((await controller.summary(ada as never)).map((r) => r.studentId)).toEqual([ADA]);
    expect(await controller.summary(bursar as never)).toEqual([]);
  });
  describe("the form teacher's view (D4)", () => {
    it("says, per pupil on the roll, whether fees are overdue — and nothing else", async () => {
      const r = await controller.classStatus(formTeacher as never, KLASS);
      const byPupil = Object.fromEntries(r.pupils.map((x) => [x.studentId, x.feesOverdue]));
      // Ada's tuition is late; Ben's only bill is due TODAY, which is not late;
      // the stranger's child is late. The leaver is not on the roll.
      expect(byPupil).toEqual({ [ADA]: true, [BEN]: false, [STRANGER]: true });
      // No amount, bill, reference or currency crosses — the two keys only.
      for (const row of r.pupils) expect(Object.keys(row).sort()).toEqual(["feesOverdue", "studentId"]);
    });

    it("is the class's own teacher's alone: another teacher is told it does not exist", async () => {
      await expect(controller.classStatus(otherTeacher as never, KLASS)).rejects.toThrow(/not found/i);
      await expect(controller.classStatus(formTeacher as never, randomUUID())).rejects.toThrow(/not found/i);
    });

    it("is audited, naming the class and how many pupils were shown", async () => {
      const a = await admin.query(`SELECT metadata FROM audit_log WHERE "schoolId" = $1 AND action = 'fee.status.read' AND "entityId" = $2`, [S, KLASS]);
      expect(a.rows.length).toBeGreaterThan(0);
      expect(a.rows[0].metadata).toMatchObject({ pupils: 3 });
    });
  });
});
