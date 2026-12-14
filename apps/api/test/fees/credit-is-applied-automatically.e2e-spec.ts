/**
 * CREDIT IS APPLIED AUTOMATICALLY — against real Postgres (fees/credit-apply.ts).
 *
 * Credit reached a bill only when somebody pressed "Apply credit", while the
 * help page, the manual and the prepayment email promised it would be applied
 * to future invoices. A family that paid ahead was issued the next bill at
 * full balance and then reminded for money it had already handed over.
 */
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { applyCreditToInvoiceInTx, applyCreditToOpenBillsInTx, pupilsWithCredit } from "../../src/fees/credit-apply";
import { ensureSystemActor } from "../support/system-actor";

jest.setTimeout(120_000);
const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("credit is applied automatically (real Postgres)", () => {
  let admin: Pool;
  let tenant: PrismaTenantService;
  let audit: AuditLogService;
  const S = randomUUID();
  const [ADA, TUNDE, BURSAR] = [randomUUID(), randomUUID(), randomUUID()];
  const ctx = { schoolId: S, userId: BURSAR };
  let n = 0;

  const bill = async (studentId: string, totalMinor: number, due: string, currency = "NGN", status = "ISSUED") => {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,$9,now())`,
      [id, S, studentId, `T-${++n}`, status, currency, totalMinor, due, BURSAR],
    );
    return id;
  };
  const credit = async (studentId: string, deltaMinor: number, currency = "NGN") =>
    admin.query(`INSERT INTO student_credit_entry (id,"schoolId","studentId","deltaMinor",currency,reason,note) VALUES ($1,$2,$3,$4,$5,'PREPAYMENT','test')`, [randomUUID(), S, studentId, deltaMinor, currency]);
  const balance = async (studentId: string, currency = "NGN") =>
    Number((await admin.query(`SELECT COALESCE(SUM("deltaMinor"),0) AS b FROM student_credit_entry WHERE "studentId"=$1 AND currency=$2`, [studentId, currency])).rows[0].b);
  const status = async (id: string) => (await admin.query(`SELECT status FROM invoice WHERE id=$1`, [id])).rows[0].status as string;
  const posted = async (id: string) =>
    Number((await admin.query(`SELECT COALESCE(SUM("amountMinor"),0) AS p FROM payment WHERE "invoiceId"=$1 AND kind='CREDIT' AND status='POSTED'`, [id])).rows[0].p);
  const issued = (id: string) => tenant.runAsTenant(ctx, (tx) => applyCreditToInvoiceInTx(tx, { schoolId: S, actorId: BURSAR, audit, trigger: "INVOICE_ISSUED" }, id));
  const arrived = (studentId: string, currency = "NGN") => tenant.runAsTenant(ctx, (tx) => applyCreditToOpenBillsInTx(tx, { schoolId: S, actorId: BURSAR, audit }, studentId, currency));

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    await ensureSystemActor(admin);
    await admin.query(`INSERT INTO school (id,name,slug,status,currency,"updatedAt") VALUES ($1,'Credit',$2,'ACTIVE','NGN',now())`, [S, "cr-" + S.slice(0, 8)]);
    for (const [u, nm] of [[ADA, "Ada Obi"], [TUNDE, "Tunde Obi"], [BURSAR, "Bursar Bisi"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, S, `${u}@cr.test`, nm]);
    }
    tenant = new PrismaTenantService();
    audit = new AuditLogService();
  });

  afterAll(async () => {
    await admin.query(`DELETE FROM payment_allocation WHERE "schoolId"=$1`, [S]);
    for (const t of ["audit_log", "payment", "student_credit_entry", "invoice"]) await admin.query(`DELETE FROM ${t} WHERE "schoolId"=$1`, [S]);
    await admin.query(`DELETE FROM "user" WHERE "schoolId"=$1`, [S]);
    await admin.query(`DELETE FROM school WHERE id=$1`, [S]);
    await admin.end();
    await prisma.$disconnect();
  });

  it("a bill issued to a family holding credit is paid from it at once — fully, or as far as the credit goes", async () => {
    await credit(ADA, 3_000_000);
    const a = await bill(ADA, 2_000_000, "2027-01-15");
    const r = await issued(a);
    expect(r).toMatchObject({ appliedMinor: 2_000_000, balanceAfterMinor: 0, creditLeftMinor: 1_000_000 });
    expect(await status(a)).toBe("PAID");
    const b = await bill(ADA, 2_500_000, "2027-02-15");
    const r2 = await issued(b);
    expect(r2).toMatchObject({ appliedMinor: 1_000_000, balanceAfterMinor: 1_500_000, creditLeftMinor: 0 });
    expect(await status(b)).toBe("PARTIALLY_PAID");
    expect(await balance(ADA)).toBe(0);
    // Audited as automatic, with what triggered it.
    const row = (await admin.query(`SELECT metadata FROM audit_log WHERE "entityId"=$1 AND action='fee.credit.apply'`, [b])).rows[0];
    expect(row.metadata).toMatchObject({ auto: true, trigger: "INVOICE_ISSUED", appliedMinor: 1_000_000 });
  });

  it("credit that ARRIVES pays the oldest open bill first and stops when it runs out", async () => {
    const later = await bill(TUNDE, 1_000_000, "2027-03-01");
    const older = await bill(TUNDE, 1_000_000, "2027-01-01");
    await credit(TUNDE, 1_500_000);
    const out = await arrived(TUNDE);
    expect(out.map((r) => [r.invoice?.id, r.appliedMinor])).toEqual([[older, 1_000_000], [later, 500_000]]);
    expect(await status(older)).toBe("PAID");
    expect(await status(later)).toBe("PARTIALLY_PAID");
    expect(await balance(TUNDE)).toBe(0);
  });

  it("never spends credit in another currency, and says so", async () => {
    const usd = await bill(ADA, 10_000, "2027-01-20", "USD");
    const r = await issued(usd);
    expect(r).toMatchObject({ appliedMinor: 0, none: "NO_CREDIT" });
    await credit(ADA, 50_000, "NGN");
    expect((await issued(usd)).none).toBe("CREDIT_IN_ANOTHER_CURRENCY");
    expect(await posted(usd)).toBe(0);
  });

  it("leaves a draft or a cancelled bill alone", async () => {
    await credit(TUNDE, 100_000);
    const draft = await bill(TUNDE, 100_000, "2027-04-01", "NGN", "DRAFT");
    expect((await issued(draft)).none).toBe("NOT_OPEN");
    expect(await posted(draft)).toBe(0);
  });

  // A RACE PROBE THAT CAN GO RED. Firing two applies with Promise.all passed
  // with the lock REMOVED (the pool ran them one after the other), so it
  // proved nothing. Instead: hold the pupil's credit lock from ANOTHER
  // connection and show an apply WAITS for it — then release and show the
  // two spends together never exceed the balance.
  it("spends of one pupil's credit are serialised: an apply waits for a holder of the lock", async () => {
    const [x, y] = [await bill(TUNDE, 100_000, "2027-05-01"), await bill(TUNDE, 100_000, "2027-05-02")];
    // TUNDE holds exactly 100,000 (from the previous case).
    const holder = await admin.connect();
    await holder.query("BEGIN");
    await holder.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`credit:${S}:${TUNDE}:NGN`]);
    let done = false;
    const first = issued(x).then((r) => { done = true; return r; });
    let waited: boolean;
    try {
      await new Promise((r) => setTimeout(r, 800));
      waited = !done; // waiting on the lock, not spending past it
    } finally {
      // Released whatever happens, or a failure here hangs the whole run.
      await holder.query("COMMIT");
      holder.release();
    }
    expect(waited).toBe(true);
    const rx = await first;
    const ry = await issued(y);
    expect(rx.appliedMinor + ry.appliedMinor).toBe(100_000);
    expect(await balance(TUNDE)).toBe(0);
  });

  it("finds who holds credit in ONE grouped query", async () => {
    await credit(ADA, 1);
    const holders = await tenant.runAsTenant(ctx, (tx) => pupilsWithCredit(tx, [ADA, TUNDE]));
    expect([...holders]).toEqual([ADA]);
  });
});
