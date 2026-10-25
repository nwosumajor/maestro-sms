/**
 * Every hosted checkout is recorded before the provider is asked — not only an
 * invoice payment (stage 4's rule, applied to every purpose).
 *
 * A prepayment, a message-credit bundle, an admission-form fee and every
 * subscription charge asked the provider for a checkout with nothing written
 * first: a double click opened two live, payable links, a provider failure left
 * no trace, and the reference existed only at the provider. Driven against real
 * Postgres: the record, the hand-back, the failure, the settlement, the
 * database's own rules, and what settlement matching makes of such a charge.
 */
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { PaymentPlansService } from "../../src/fees/payment-plans.service";
import { MessageCreditsService } from "../../src/notifications/message-credits.service";
import { beginCheckoutInTx, completeCheckout } from "../../src/payments/checkout-attempt";
import { settlementFacts, matchLine } from "../../src/fees/settlement-record";
import { ensureSystemActor, SYSTEM_ACTOR_ID } from "../support/system-actor";
import { MESSAGE_CREDIT_BUNDLES } from "@sms/types";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("every checkout is recorded (real Postgres)", () => {
  let admin: Pool;
  let plans: PaymentPlansService;
  let credits: MessageCreditsService;
  let tenant: PrismaTenantService;
  let audit: AuditLogService;
  const S = randomUUID();
  const [MUM, ADA, BURSAR] = [randomUUID(), randomUUID(), randomUUID()];
  const mum = { schoolId: S, userId: MUM, roles: ["parent"], permissions: ["fee.read"] };
  const bursar = { schoolId: S, userId: BURSAR, roles: ["bursar"], permissions: ["billing.manage"] };
  let opened = 0;
  let refuse = false;
  const paystack = {
    isConfigured: () => true,
    initialize: jest.fn(async ({ reference }: { reference: string }) => {
      if (refuse) throw new Error("provider down");
      opened++;
      return { authorizationUrl: `https://checkout.test/${reference}` };
    }),
  };
  const attempts = async (purpose: string) =>
    (await admin.query(`SELECT reference, status, "failureReason", "payerId", "subjectKey", "chargedMinor" FROM payment_attempt WHERE "schoolId" = $1 AND purpose = $2 ORDER BY "createdAt"`, [S, purpose])).rows as Array<{
      reference: string; status: string; failureReason: string | null; payerId: string | null; subjectKey: string; chargedMinor: number;
    }>;

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    await ensureSystemActor(admin);
    await admin.query(`INSERT INTO school (id,name,slug,status,currency,"paystackSubaccountCode","updatedAt") VALUES ($1,'Checkouts',$2,'ACTIVE','NGN','ACCT_school',now())`, [S, "co-" + S.slice(0, 8)]);
    for (const [u, n] of [[MUM, "Mrs Obi"], [ADA, "Ada Obi"], [BURSAR, "Bursar Bisi"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, S, `${u}@co.test`, n]);
    }
    await admin.query(`INSERT INTO parent_child (id,"schoolId","parentId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, MUM, ADA]);
    tenant = new PrismaTenantService();
    audit = new AuditLogService();
    const region = { forSchool: async () => ({ currency: "NGN", timezone: "Africa/Lagos", locale: "en-NG" }) };
    plans = new PaymentPlansService(tenant as never, audit, { enqueue: jest.fn(), enqueueMany: jest.fn() } as never, paystack as never, region as never);
    credits = new MessageCreditsService(tenant as never, audit, paystack as never);
  });

  afterAll(async () => {
    for (const t of ["audit_log", "message_credit_entry", "student_credit_entry", "payment_attempt", "parent_child", "user_role"]) {
      await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [S]);
    }
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM school WHERE id = $1`, [S]);
    await admin.end();
    await prisma.$disconnect();
  });

  it("a prepayment is recorded before the provider is asked, and a second click is handed the SAME checkout", async () => {
    const first = await plans.initPrepay(mum as never, ADA, 50_000);
    const again = await plans.initPrepay(mum as never, ADA, 50_000);
    expect(again).toEqual(first);
    expect(opened).toBe(1);
    expect(await attempts("PREPAY")).toEqual([
      expect.objectContaining({ reference: first.reference, status: "PENDING", payerId: MUM, subjectKey: ADA, chargedMinor: 50_000 }),
    ]);
    // A different amount is a different checkout.
    const other = await plans.initPrepay(mum as never, ADA, 20_000);
    expect(other.reference).not.toBe(first.reference);
    expect(opened).toBe(2);
  });

  it("a prepayment is the SCHOOL's money: split to its subaccount, and refused while it has none", async () => {
    paystack.initialize.mockClear();
    const { reference } = await plans.initPrepay(mum as never, ADA, 41_000);
    expect(paystack.initialize).toHaveBeenCalledWith(expect.objectContaining({ subaccount: "ACCT_school", bearer: "subaccount" }));
    const row = (await admin.query(`SELECT "splitTo" FROM payment_attempt WHERE reference = $1`, [reference])).rows[0] as { splitTo: string };
    expect(row.splitTo).toBe("ACCT_school");
    await admin.query(`UPDATE school SET "paystackSubaccountCode" = NULL WHERE id = $1`, [S]);
    try {
      paystack.initialize.mockClear();
      await expect(plans.initPrepay(mum as never, ADA, 42_000)).rejects.toThrow(/registered its bank for settlement/);
      expect(paystack.initialize).not.toHaveBeenCalled();
    } finally {
      await admin.query(`UPDATE school SET "paystackSubaccountCode" = 'ACCT_school' WHERE id = $1`, [S]);
    }
  });

  it("a provider failure is recorded with its reason, and the next try opens a fresh checkout", async () => {
    refuse = true;
    await expect(plans.initPrepay(mum as never, ADA, 7_000)).rejects.toThrow("provider down");
    refuse = false;
    expect((await attempts("PREPAY")).at(-1)).toMatchObject({ status: "FAILED", failureReason: "provider down", chargedMinor: 7_000 });
    const retry = await plans.initPrepay(mum as never, ADA, 7_000);
    expect((await attempts("PREPAY")).at(-1)).toMatchObject({ reference: retry.reference, status: "PENDING" });
  });

  it("the money arriving marks the checkout SUCCEEDED, in the settlement's own transaction", async () => {
    const { reference } = await plans.initPrepay(mum as never, ADA, 50_000);
    await plans.applyPrepayment({ event: "charge.success", data: { reference, amount: 50_000, currency: "NGN", metadata: { kind: "prepay", schoolId: S, studentId: ADA, payerId: MUM } } } as never);
    const row = (await admin.query(`SELECT status, "settledAt" FROM payment_attempt WHERE reference = $1`, [reference])).rows[0] as { status: string; settledAt: Date | null };
    expect(row.status).toBe("SUCCEEDED");
    expect(row.settledAt).not.toBeNull();
  });

  it("a message-credit bundle is recorded and handed back the same way", async () => {
    const bundle = MESSAGE_CREDIT_BUNDLES[0];
    const a = await credits.initPurchase(bursar as never, bundle.id);
    const b = await credits.initPurchase(bursar as never, bundle.id);
    expect(b.reference).toBe(a.reference);
    expect(await attempts("MESSAGE_CREDITS")).toEqual([expect.objectContaining({ subjectKey: bundle.id, payerId: BURSAR, status: "PENDING" })]);
  });

  it("a payer with no account (an admission applicant) is recorded as unknown — never invented — and still handed back", async () => {
    const APP = randomUUID();
    const req = { purpose: "ADMISSION_FORM" as const, subjectKey: APP, schoolId: S, payerId: null, actorId: SYSTEM_ACTOR_ID, provider: "PAYSTACK" as const, currency: "NGN", amountMinor: 5_000, reference: `ADM-${APP.slice(0, 8)}-1`, splitTo: "PLATFORM" };
    const first = await tenant.runAsTenant({ schoolId: S, userId: SYSTEM_ACTOR_ID }, (tx) => beginCheckoutInTx(tx, audit, req));
    expect(first.kind).toBe("new");
    await completeCheckout(tenant as never, { schoolId: S, userId: SYSTEM_ACTOR_ID }, first.attemptId, "https://checkout.test/adm");
    const second = await tenant.runAsTenant({ schoolId: S, userId: SYSTEM_ACTOR_ID }, (tx) => beginCheckoutInTx(tx, audit, { ...req, reference: `ADM-${APP.slice(0, 8)}-2` }));
    expect(second).toMatchObject({ kind: "reuse", reference: req.reference, authorizationUrl: "https://checkout.test/adm" });
    expect((await attempts("ADMISSION_FORM")).map((r) => r.payerId)).toEqual([null]);
  });

  it("the database keeps an invoice checkout as strict as before, and one opening per thing at a time", async () => {
    const insert = (purpose: string, invoiceId: string | null, payerId: string | null, subjectKey: string | null, status = "CREATED") =>
      admin.query(
        `INSERT INTO payment_attempt (id,"schoolId",reference,purpose,"invoiceId","payerId","subjectKey",provider,currency,"invoiceAmountMinor","chargedMinor",status,"updatedAt")
         VALUES (gen_random_uuid(),$1,$2,$3,$4,$5,$6,'PAYSTACK','NGN',100,100,$7,now())`,
        [S, `X-${randomUUID()}`, purpose, invoiceId, payerId, subjectKey, status],
      );
    await expect(insert("INVOICE", null, MUM, null)).rejects.toMatchObject({ code: "23514" });
    await expect(insert("PREPAY", null, MUM, null)).rejects.toMatchObject({ code: "23514" });
    await expect(insert("REFUND", null, MUM, "x")).rejects.toMatchObject({ code: "23514" });
    const key = `race-${randomUUID()}`;
    await insert("PREPAY", null, MUM, key);
    await expect(insert("PREPAY", null, MUM, key)).rejects.toMatchObject({ code: "23505" });
    // The anonymous payer collides with itself too (NULLs never would).
    await insert("ADMISSION_FORM", null, null, key);
    await expect(insert("ADMISSION_FORM", null, null, key)).rejects.toMatchObject({ code: "23505" });
  });

  it("settlement matching calls such a charge OURS-but-not-a-bill, never someone else's", async () => {
    const { reference } = await plans.initPrepay(mum as never, ADA, 33_000);
    const facts = await tenant.runAsTenantReadOnly({ schoolId: S, userId: BURSAR }, (tx) => settlementFacts(tx, [reference]));
    expect(matchLine(facts, { reference, currency: "NGN", amountMinor: 33_000 }, false).status).toBe("OTHER");
  });
});
