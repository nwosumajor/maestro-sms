// =============================================================================
// A till counted against its own day (finance stage 6c — the cash desk)
// =============================================================================
// The end of day is what one person KEYED at the desk on one SCHOOL day. Real
// engine, real Postgres, in a Lagos school (UTC+1) on a fixed day, so the
// boundary is tested rather than assumed:
//   1. 23:30 UTC on the 9th is 00:30 on the 10th in Lagos — it is the 10th's;
//      22:59 UTC on the 9th is the 9th's;
//   2. a payment a RAIL settled is not the desk's, even stored under the
//      bursar's id (rails record whoever raised the invoice);
//   3. totals are per currency, method, kind and status — a refund is not
//      netted into the takings, naira and dollars are never added;
//   4. a cashier sees their own till only (another's is 404); the office sees
//      any, with everyone who keyed that day; a parent sees nothing (404);
//   5. a malformed day is a 400;
//   6. a cashier can find a pupil to take money for — searched, with a total.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "till-day-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { CashierService } from "../../src/fees/cashier.service";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("a till counted against its own day (real Postgres)", () => {
  let admin: Pool;
  let cashierSvc: CashierService;
  const S = randomUUID();
  const BURSAR = randomUUID();
  const CASHIER = randomUUID();
  const PARENT = randomUUID();
  const ADA = randomUUID();
  const INV = randomUUID();
  const INV_USD = randomUUID();
  const DAY = "2027-03-10";
  const bursar = { schoolId: S, userId: BURSAR, roles: ["bursar"], permissions: ["fee.read", "fee.manage", "fee.approve"] };
  const cashier = { schoolId: S, userId: CASHIER, roles: ["cashier"], permissions: ["fee.read", "fee.payment.record"] };
  const parent = { schoolId: S, userId: PARENT, roles: ["parent"], permissions: ["fee.read"] };

  /** A payment as the desk (manual) or a rail (not) wrote it, keyed at `at`. */
  const pay = async (o: { by: string; amount: number; method: string; at: string; status?: string; kind?: string; manual?: boolean; invoice?: string }) => {
    await admin.query(
      `INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,kind,status,"recordedById",manual,"createdAt","paidAt")
       VALUES ($1,$2,$3,$4,$5::"PaymentMethod",$6::"PaymentKind",$7::"PaymentStatus",$8,$9,$10::timestamp,$10::timestamp)`,
      [randomUUID(), S, o.invoice ?? INV, o.amount, o.method, o.kind ?? "PAYMENT", o.status ?? "PENDING_APPROVAL", o.by, o.manual ?? true, o.at],
    );
  };

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    await admin.query(`INSERT INTO school (id,name,slug,status,currency,timezone,"updatedAt") VALUES ($1,'Till',$2,'ACTIVE','NGN','Africa/Lagos',now())`, [S, "till-" + S.slice(0, 8)]);
    for (const [u, n] of [[BURSAR, "Bursar Bisi"], [CASHIER, "Cashier Chidi"], [PARENT, "Mrs Obi"], [ADA, "Ada Obi"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, S, `${u}@till.test`, n]);
    }
    const role = ((await admin.query(`INSERT INTO role (id,name) VALUES (gen_random_uuid(),'student') ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name RETURNING id`)).rows[0] as { id: string }).id;
    await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, ADA, role]);
    for (const [id, cur] of [[INV, "NGN"], [INV_USD, "USD"]]) {
      await admin.query(
        `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","issuedAt","updatedAt")
         VALUES ($1,$2,$3,$4,'ISSUED',$5,9000000,'2027-04-01'::date,$6,now(),now())`,
        [id, S, ADA, `TILL-${cur}`, cur, BURSAR],
      );
    }
    // PENDING_APPROVAL rows need no allocation (the deferred trigger checks
    // POSTED ones), which keeps this fixture to the property under test.
    await pay({ by: CASHIER, amount: 10_000, method: "CASH", at: "2027-03-09 23:30:00" }); // 00:30 Lagos on the 10th
    await pay({ by: CASHIER, amount: 7_000, method: "CASH", at: "2027-03-09 22:59:00" }); // 23:59 Lagos on the 9th
    await pay({ by: CASHIER, amount: 4_000, method: "BANK_TRANSFER", at: "2027-03-10 12:00:00" });
    await pay({ by: CASHIER, amount: 300, method: "CASH", at: "2027-03-10 13:00:00", invoice: INV_USD });
    await pay({ by: CASHIER, amount: 2_000, method: "CASH", at: "2027-03-10 14:00:00", status: "REJECTED" });
    await pay({ by: BURSAR, amount: 50_000, method: "CASH", at: "2027-03-10 09:00:00" });
    await pay({ by: BURSAR, amount: 5_000, method: "CASH", at: "2027-03-10 10:00:00", kind: "REFUND" });
    await pay({ by: BURSAR, amount: 99_000, method: "CARD", at: "2027-03-10 11:00:00", manual: false }); // a RAIL, under the bursar's id
    cashierSvc = new CashierService(new PrismaTenantService() as never);
  });

  afterAll(async () => {
    for (const t of ["payment", "invoice", "user_role"]) await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM school WHERE id = $1`, [S]);
    await admin.end();
    await prisma.$disconnect();
  });

  it("counts the school's day, not UTC's: 00:30 Lagos is in, 23:59 the night before is out", async () => {
    const day = await cashierSvc.day(cashier as never, { date: DAY });
    expect(day).toMatchObject({ date: DAY, timezone: "Africa/Lagos", scope: "OWN", recorderId: CASHIER, recorderName: "Cashier Chidi" });
    const amounts = day.payments.items.map((i) => i.amountMinor).sort((a, b) => a - b);
    expect(amounts).toEqual([300, 2_000, 4_000, 10_000]); // not the 7,000 from the 9th
    expect(day.payments).toMatchObject({ total: 4, shown: 4 });
  });

  it("totals per currency, method, kind and status — naira and dollars never added, rejected kept apart", async () => {
    const day = await cashierSvc.day(cashier as never, { date: DAY });
    expect(day.totals).toEqual(
      expect.arrayContaining([
        { currency: "NGN", method: "CASH", kind: "PAYMENT", status: "PENDING_APPROVAL", count: 1, amountMinor: 10_000 },
        { currency: "NGN", method: "BANK_TRANSFER", kind: "PAYMENT", status: "PENDING_APPROVAL", count: 1, amountMinor: 4_000 },
        { currency: "NGN", method: "CASH", kind: "PAYMENT", status: "REJECTED", count: 1, amountMinor: 2_000 },
        { currency: "USD", method: "CASH", kind: "PAYMENT", status: "PENDING_APPROVAL", count: 1, amountMinor: 300 },
      ]),
    );
    expect(day.totals).toHaveLength(4);
  });

  it("leaves out what a RAIL settled, even stored under the bursar's id — and keeps a refund apart from takings", async () => {
    const day = await cashierSvc.day(bursar as never, { date: DAY });
    expect(day.payments.items.map((i) => i.amountMinor).sort((a, b) => a - b)).toEqual([5_000, 50_000]); // not the 99,000 card payment
    expect(day.totals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "PAYMENT", amountMinor: 50_000 }),
        expect.objectContaining({ kind: "REFUND", amountMinor: 5_000 }),
      ]),
    );
  });

  it("lets the office open any till and see who keyed that day; a cashier only their own; a parent nothing", async () => {
    const office = await cashierSvc.day(bursar as never, { date: DAY, recorderId: CASHIER });
    expect(office).toMatchObject({ scope: "OFFICE", recorderId: CASHIER });
    expect(office.recorders).toEqual([
      { id: CASHIER, name: "Cashier Chidi", count: 4 },
      { id: BURSAR, name: "Bursar Bisi", count: 2 },
    ]);
    await expect(cashierSvc.day(cashier as never, { date: DAY, recorderId: BURSAR })).rejects.toMatchObject({ status: 404 });
    expect((await cashierSvc.day(cashier as never, { date: DAY })).recorders).toEqual([]);
    await expect(cashierSvc.day(parent as never, { date: DAY })).rejects.toMatchObject({ status: 404 });
  });

  it("refuses a day that is not a real day", async () => {
    for (const bad of ["2027-02-30", "10/03/2027", "yesterday"]) {
      await expect(cashierSvc.day(bursar as never, { date: bad })).rejects.toMatchObject({ status: 400 });
    }
  });

  it("finds a pupil for a cashier — searched, capped, with a total", async () => {
    await expect(cashierSvc.searchPupils(cashier as never, "ada")).resolves.toEqual({ items: [{ id: ADA, name: "Ada Obi" }], total: 1 });
    await expect(cashierSvc.searchPupils(cashier as never, "a")).resolves.toEqual({ items: [], total: 0 }); // too short to search
    await expect(cashierSvc.searchPupils(parent as never, "ada")).rejects.toMatchObject({ status: 404 });
  });
});
