/**
 * School money the platform holds is owed to the school WHATEVER it was for —
 * not only a bill payment.
 *
 * A prepayment, a dedicated-account transfer that became credit and an
 * admission form fee land in the platform's account the same way a bill payment
 * does when they cannot be split to the school, and none is a `payment` row —
 * so the held figure never saw them and the platform owed them to nobody on
 * any screen. Driven against real Postgres: each rail records what it took,
 * once; the school's figure shows it by kind; one release pays bills and
 * receipts over together; and the database refuses anything but that release.
 */
process.env.AUTH_SECRET = process.env.AUTH_SECRET || "held-receipt-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { AdmissionsService } from "../../src/admissions/admissions.service";
import { PaymentPlansService } from "../../src/fees/payment-plans.service";
import { SettlementReleaseService } from "../../src/operator/settlement-release.service";
import { heldByCurrencyInTx } from "../../src/fees/held-settlement";
import { admissionFormSealFields, sealCheckout } from "../../src/payments/checkout-seal";
import { ensureSystemActor } from "../support/system-actor";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("school money the platform holds (real Postgres)", () => {
  let admin: Pool;
  let app: Pool;
  let tenant: PrismaTenantService;
  let admissions: AdmissionsService;
  let plans: PaymentPlansService;
  let release: SettlementReleaseService;
  const S = randomUUID(); // no settlement bank: everything lands with the platform
  const T = randomUUID(); // has one: nothing is held
  const [OP, PUPIL, PUPIL_T, INV] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const [APP, APP_T] = [randomUUID(), randomUUID()];
  const operator = { schoolId: S, userId: OP, roles: ["super_admin"], permissions: ["platform.settlement.release"] };

  const receipts = async (school: string) =>
    (await admin.query(`SELECT source, reference, currency, "amountMinor", "platformReleaseId" FROM platform_held_receipt WHERE "schoolId" = $1 ORDER BY "createdAt", reference`, [school])).rows as Array<{
      source: string; reference: string; currency: string; amountMinor: number; platformReleaseId: string | null;
    }>;
  const formFeeEvent = (school: string, applicationId: string, reference: string, amount: number) => ({
    event: "charge.success",
    data: {
      reference,
      amount,
      currency: "NGN",
      metadata: {
        kind: "admission_form",
        applicationId,
        schoolId: school,
        seal: sealCheckout(admissionFormSealFields({ reference, applicationId, schoolId: school, chargedMinor: amount, currency: "NGN" })),
      },
    },
  });
  /** A checkout as the rail records it before the provider is asked. */
  const attempt = (school: string, purpose: string, subjectKey: string, reference: string, amount: number, splitTo: string, payerId: string | null = null) =>
    admin.query(
      `INSERT INTO payment_attempt (id,"schoolId",reference,purpose,"subjectKey","payerId",provider,currency,"invoiceAmountMinor","chargedMinor",status,"splitTo","updatedAt")
       VALUES (gen_random_uuid(),$1,$2,$3,$4,$7,'PAYSTACK','NGN',$5,$5,'PENDING',$6,now())`,
      [school, reference, purpose, subjectKey, amount, splitTo, payerId],
    );

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    app = new Pool({ connectionString: APP_URL });
    await ensureSystemActor(admin);
    await admin.query(`INSERT INTO school (id,name,slug,status,currency,"updatedAt") VALUES ($1,'Held',$2,'ACTIVE','NGN',now())`, [S, "hr-" + S.slice(0, 8)]);
    await admin.query(`INSERT INTO school (id,name,slug,status,currency,"paystackSubaccountCode","updatedAt") VALUES ($1,'Banked',$2,'ACTIVE','NGN','ACCT_banked',now())`, [T, "hb-" + T.slice(0, 8)]);
    for (const [u, sch] of [[OP, S], [PUPIL, S], [PUPIL_T, T]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,'Held','x',now())`, [u, sch, `${u}@hr.test`]);
    }
    for (const [id, sch] of [[APP, S], [APP_T, T]]) {
      await admin.query(`INSERT INTO admission_application (id,"schoolId","applicantName","applicantEmail","childName","formFeeMinor","updatedAt") VALUES ($1,$2,'Parent','p@t','Kid',5000,now())`, [id, sch]);
    }
    // A bill payment the platform already holds, so a release has both kinds to cover.
    await admin.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","updatedAt") VALUES ($1,$2,$3,'HR-1','PAID','NGN',40000,now(),$4,now())`,
      [INV, S, PUPIL, OP],
    );
    await admin.query(
      `WITH p AS (INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,"recordedById","settledToPlatform")
                  VALUES (gen_random_uuid(),$1,$2,40000,'CARD',$3,true) RETURNING id)
       INSERT INTO payment_allocation (id,"schoolId","paymentId","invoiceId","amountMinor","allocatedById") SELECT gen_random_uuid(),$1,id,$2,40000,$3 FROM p`,
      [S, INV, OP],
    );
    tenant = new PrismaTenantService();
    const audit = new AuditLogService();
    const region = { forSchool: async () => ({ currency: "NGN", timezone: "Africa/Lagos", locale: "en-NG" }) };
    admissions = Object.create(AdmissionsService.prototype) as AdmissionsService;
    Object.assign(admissions, { db: tenant, region, logger: { error: jest.fn(), warn: jest.fn(), log: jest.fn() } });
    plans = new PaymentPlansService(tenant as never, audit, { enqueue: jest.fn(), enqueueMany: jest.fn() } as never, {} as never, region as never);
    release = new SettlementReleaseService(tenant as never, audit as never, { client: { school: { findFirst: async () => ({ id: S }) } } } as never);
  });

  afterAll(async () => {
    for (const sch of [S, T]) {
      for (const t of ["audit_log", "platform_held_receipt", "student_credit_entry", "payment_attempt", "payment_allocation", "payment", "invoice", "platform_settlement_release", "admission_application"]) {
        await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [sch]);
      }
      await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [sch]);
      await admin.query(`DELETE FROM school WHERE id = $1`, [sch]);
    }
    await app.end();
    await admin.end();
    await prisma.$disconnect();
  });

  it("an admission form fee taken with no school bank is OWED to the school — recorded once, however often the webhook comes", async () => {
    await attempt(S, "ADMISSION_FORM", APP, `ADM-${APP.slice(0, 8)}-1`, 5000, "PLATFORM");
    const evt = formFeeEvent(S, APP, `ADM-${APP.slice(0, 8)}-1`, 5000);
    await admissions.applyFormFeePayment(evt as never);
    await admissions.applyFormFeePayment(evt as never); // a provider retry
    expect(await receipts(S)).toEqual([expect.objectContaining({ source: "ADMISSION_FORM_FEE", currency: "NGN", amountMinor: 5000, platformReleaseId: null })]);
    // The fee is paid as before — this records the debt, it changes nothing for the applicant.
    expect((await admin.query(`SELECT "formFeePaidAt" IS NOT NULL AS paid FROM admission_application WHERE id = $1`, [APP])).rows[0]).toEqual({ paid: true });
  });

  it("a form fee split to the school's own account is the school's already — nothing is held", async () => {
    await attempt(T, "ADMISSION_FORM", APP_T, `ADM-${APP_T.slice(0, 8)}-1`, 5000, "ACCT_banked");
    await admissions.applyFormFeePayment(formFeeEvent(T, APP_T, `ADM-${APP_T.slice(0, 8)}-1`, 5000) as never);
    expect(await receipts(T)).toEqual([]);
  });

  it("a prepayment opened with no split (before the routing rule) is owed to the school, beside the pupil's credit", async () => {
    const ref = `PRE-${PUPIL.slice(0, 8)}-old`;
    await attempt(S, "PREPAY", PUPIL, ref, 12000, "PLATFORM", OP);
    await plans.applyPrepayment({ event: "charge.success", data: { reference: ref, amount: 12000, currency: "NGN", metadata: { kind: "prepay", schoolId: S, studentId: PUPIL } } } as never);
    expect((await receipts(S)).find((r) => r.reference === ref)).toMatchObject({ source: "PREPAYMENT", amountMinor: 12000 });
    expect((await admin.query(`SELECT "deltaMinor" FROM student_credit_entry WHERE reference = $1`, [ref])).rows).toEqual([{ deltaMinor: 12000 }]);
  });

  it("a dedicated-account transfer that became credit is owed to the school when the account had no split", async () => {
    await plans.addCreditFromTransfer(S, PUPIL, 8000, "VA-TRF-HELD-1", "NGN", "PLATFORM");
    await plans.addCreditFromTransfer(S, PUPIL, 8000, "VA-TRF-HELD-1", "NGN", "PLATFORM"); // retried
    expect((await receipts(S)).filter((r) => r.reference === "VA-TRF-HELD-1")).toEqual([expect.objectContaining({ source: "TRANSFER_TO_CREDIT", amountMinor: 8000 })]);
    // Split to the school, the same transfer is the school's already.
    await plans.addCreditFromTransfer(T, PUPIL_T, 8000, "VA-TRF-SPLIT-1", "NGN", "ACCT_banked");
    expect(await receipts(T)).toEqual([]);
  });

  it("the school's held figure counts every kind, per currency, and says what it is made of", async () => {
    const held = await tenant.runAsTenantReadOnly({ schoolId: S, userId: OP }, (tx) => heldByCurrencyInTx(tx, S));
    expect(held).toEqual([
      {
        currency: "NGN",
        amountMinor: 40000 + 5000 + 12000 + 8000,
        paymentCount: 4,
        sources: expect.arrayContaining([
          { source: "INVOICE_PAYMENT", count: 1, amountMinor: 40000 },
          { source: "ADMISSION_FORM_FEE", count: 1, amountMinor: 5000 },
          { source: "PREPAYMENT", count: 1, amountMinor: 12000 },
          { source: "TRANSFER_TO_CREDIT", count: 1, amountMinor: 8000 },
        ]),
      },
    ]);
  });

  it("ONE release pays bills and receipts over together, and a second finds nothing", async () => {
    const after = await release.release(operator as never, S, { reference: "BANK-HELD-1", currency: "NGN" });
    expect(after.held).toEqual([]);
    const r = (await admin.query(`SELECT id, "amountMinor", "paymentCount" FROM platform_settlement_release WHERE "schoolId" = $1`, [S])).rows as Array<{ id: string; amountMinor: number; paymentCount: number }>;
    expect(r).toEqual([expect.objectContaining({ amountMinor: 65000, paymentCount: 4 })]);
    expect((await receipts(S)).every((x) => x.platformReleaseId === r[0].id)).toBe(true);
    await expect(release.release(operator as never, S, { reference: "BANK-HELD-2", currency: "NGN" })).rejects.toThrow(/nothing held/i);
  });

  it("the app role may only stamp a receipt with a release, once — never change, unrelease or delete it", async () => {
    const c = await app.connect();
    const asSchool = async (sql: string) => {
      await c.query("BEGIN");
      await c.query(`SELECT set_config('app.current_school_id', $1, true)`, [S]);
      try {
        return await c.query(sql);
      } finally {
        await c.query("ROLLBACK");
      }
    };
    try {
      await expect(asSchool(`UPDATE platform_held_receipt SET "amountMinor" = 1`)).rejects.toMatchObject({ code: "42501" });
      await expect(asSchool(`UPDATE platform_held_receipt SET "platformReleaseId" = NULL`)).rejects.toMatchObject({ code: "23514" });
      await expect(asSchool(`DELETE FROM platform_held_receipt`)).rejects.toMatchObject({ code: "42501" });
    } finally {
      c.release();
    }
  });
});
