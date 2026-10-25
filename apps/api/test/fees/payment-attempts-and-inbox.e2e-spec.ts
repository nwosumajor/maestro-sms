// =============================================================================
// Payment attempts + the webhook inbox — real Postgres (finance stage 4)
// =============================================================================
// Plan §5.4, §6.3, §6.6. Drives:
//   1. an attempt is written BEFORE the provider is asked, and a second click,
//      a second tab or a retried request never opens a second live checkout;
//   2. the same Idempotency-Key is the same attempt; on another invoice, a 409;
//   3. a provider that fails leaves a FAILED attempt with the reason;
//   4. the webhook settles the attempt (one reference from event to receipt),
//      and a redelivery of a processed event is not dispatched again;
//   5. a delivery whose dispatch throws is FAILED, the error still reaches the
//      gateway (so it retries), and an operator's replay settles it;
//   6. the app role can record an outcome and can never edit the evidence.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "payment-attempts-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma, PrismaClient } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { NotificationService } from "../../src/notifications/notification.service";
import { InvoiceSettlementService } from "../../src/fees/settlement.service";
import { PaymentGatewayService } from "../../src/fees/payment-gateway.service";
import { GatewayEventService } from "../../src/payments/gateway-event.service";
import { GatewayInboxService } from "../../src/fees/gateway-inbox.service";
import { invoiceSealFields, sealCheckout } from "../../src/payments/checkout-seal";
import type { PaystackEvent } from "../../src/payments/paystack.service";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("payment attempts + webhook inbox (real Postgres)", () => {
  let admin: Pool;
  let app: Pool;
  let privileged: PrismaClient;
  let gateway: PaymentGatewayService;
  let events: GatewayEventService;
  let inbox: GatewayInboxService;
  const S = randomUUID();
  const STAFF = randomUUID();
  const PARENT = randomUUID();
  const OTHER = randomUUID();
  const STUDENT = randomUUID();
  const INV1 = randomUUID();
  const INV2 = randomUUID();
  const INV3 = randomUUID();
  const INV4 = randomUUID();
  const parent = { schoolId: S, userId: PARENT, roles: ["parent"], permissions: ["fee.read"] };
  const other = { schoolId: S, userId: OTHER, roles: ["parent"], permissions: ["fee.read"] };
  const operator = { schoolId: S, userId: STAFF, roles: ["super_admin"], permissions: ["fee.reconcile.run"] };
  let urlN = 0;
  const paystack = {
    isConfigured: () => true,
    initialize: jest.fn(async () => {
      await new Promise((r) => setTimeout(r, 50)); // a provider takes a moment
      return { authorizationUrl: `https://checkout.test/${++urlN}` };
    }),
    verify: (raw: Buffer | undefined) => (raw ? (JSON.parse(raw.toString()) as PaystackEvent) : null),
  };

  /** A charge.success Paystack would send for an attempt WE opened. */
  const chargeEvent = (reference: string, invoiceId: string, amount: number, txnId: number): PaystackEvent => ({
    event: "charge.success",
    data: {
      id: txnId,
      reference,
      amount,
      currency: "NGN",
      metadata: {
        kind: "invoice",
        invoiceId,
        schoolId: S,
        payerId: PARENT,
        invoiceAmountMinor: amount,
        platformFeeMinor: 0,
        feeBearer: "PARENT",
        seal: sealCheckout(
          invoiceSealFields({ reference, invoiceId, schoolId: S, payerId: PARENT, invoiceAmountMinor: amount, platformFeeMinor: 0, chargedMinor: amount, currency: "NGN" }),
        ),
      },
    },
  });

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    app = new Pool({ connectionString: APP_URL });
    privileged = new PrismaClient({ datasourceUrl: ADMIN_URL });
    await admin.query(`INSERT INTO school (id,name,slug,status,currency,"updatedAt") VALUES ($1,'PA',$2,'ACTIVE','NGN',now())`, [S, "pa-" + S.slice(0, 8)]);
    for (const [u, n] of [[STAFF, "Staff"], [PARENT, "Parent"], [OTHER, "Other parent"], [STUDENT, "Pupil"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, S, `${u}@pa.test`, n]);
    }
    await admin.query(`INSERT INTO parent_child (id,"schoolId","parentId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, PARENT, STUDENT]);
    for (const [id, ref] of [[INV1, "PA-1"], [INV2, "PA-2"], [INV3, "PA-3"], [INV4, "PA-4"]]) {
      await admin.query(
        `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","updatedAt")
         VALUES ($1,$2,$3,$4,'ISSUED','NGN',50000,now(),$5,now())`,
        [id, S, STUDENT, ref, STAFF],
      );
    }
    const tenant = new PrismaTenantService() as never;
    const audit = new AuditLogService();
    const notifications = new NotificationService(tenant, audit, { add: jest.fn() } as never);
    const settlement = new InvoiceSettlementService(tenant, audit, notifications, { isActive: async () => true } as never);
    events = new GatewayEventService();
    gateway = new PaymentGatewayService(
      tenant, audit, paystack as never, {} as never, { client: null } as never, notifications,
      { effective: async () => ({ bearer: "PARENT", flatMinor: 0, percentBp: 0, capMinor: null }) } as never,
      {} as never, {} as never, {} as never, events, settlement, {} as never, {} as never,
      { isConfigured: () => false } as never,
      { forSchool: async () => ({ country: "NG", currency: "NGN" }) } as never,
    );
    inbox = new GatewayInboxService({ client: privileged } as never, events, gateway, {} as never, audit);
  });

  afterAll(async () => {
    const q = (sql: string) => admin.query(sql, [S]);
    await admin.query(`DELETE FROM gateway_event WHERE "schoolId" = $1 OR reference LIKE 'PAY-%' AND payload::text LIKE $2`, [S, `%${S}%`]);
    for (const t of ["notification_delivery", "notification", "audit_log", "payment_attempt", "receipt", "document_sequence", "payment_allocation", "payment", "invoice", "parent_child"]) await q(`DELETE FROM ${t} WHERE "schoolId" = $1`);
    await q(`DELETE FROM "user" WHERE "schoolId" = $1`);
    await q(`DELETE FROM school WHERE id = $1`);
    await privileged.$disconnect();
    await app.end();
    await admin.end();
    await prisma.$disconnect();
  });

  const attempts = async (invoiceId: string) =>
    (await admin.query(`SELECT reference, status, "authorizationUrl", "paymentId", "failureReason" FROM payment_attempt WHERE "invoiceId" = $1 ORDER BY "createdAt"`, [invoiceId])).rows;

  let ref1 = "";

  it("records the attempt BEFORE asking the provider, and a second click hands back the SAME checkout", async () => {
    paystack.initialize.mockClear();
    const a = await gateway.initInvoicePayment(parent as never, INV1);
    const b = await gateway.initInvoicePayment(parent as never, INV1);
    expect(paystack.initialize).toHaveBeenCalledTimes(1);
    expect(b).toMatchObject({ reference: a.reference, authorizationUrl: a.authorizationUrl, attemptId: a.attemptId, reused: true });
    expect(a.reused).toBe(false);
    const rows = await attempts(INV1);
    expect(rows).toEqual([expect.objectContaining({ reference: a.reference, status: "PENDING", authorizationUrl: a.authorizationUrl })]);
    ref1 = a.reference;
  });

  it("two clicks at the same instant open ONE checkout", async () => {
    paystack.initialize.mockClear();
    const out = await Promise.allSettled([gateway.initInvoicePayment(parent as never, INV2), gateway.initInvoicePayment(parent as never, INV2)]);
    expect(paystack.initialize).toHaveBeenCalledTimes(1);
    const ok = out.filter((o) => o.status === "fulfilled");
    expect(ok.length).toBeGreaterThanOrEqual(1);
    for (const o of out) if (o.status === "rejected") expect((o.reason as { status?: number }).status).toBe(409);
    expect(await attempts(INV2)).toHaveLength(1);
  });

  it("only ONE checkout can be opening at a time — at the database, not only in the service", async () => {
    // A timing-dependent race test passed with the lock removed, so the rule is
    // proven where it lives: the second CREATED row for (invoice, payer) is
    // refused outright, whatever the code did first.
    const ins = (ref: string) =>
      admin.query(
        `INSERT INTO payment_attempt (id,"schoolId",reference,"invoiceId","payerId",provider,currency,"invoiceAmountMinor","chargedMinor","updatedAt")
         VALUES (gen_random_uuid(),$1,$2,$3,$4,'PAYSTACK','NGN',50000,50000,now())`,
        [S, ref, INV4, PARENT],
      );
    await ins("RAW-OPEN-1");
    await expect(ins("RAW-OPEN-2")).rejects.toMatchObject({ code: "23505" });
    // A fresh one blocks the payer with the honest 409…
    await expect(gateway.initInvoicePayment(parent as never, INV4)).rejects.toMatchObject({ status: 409 });
    // …and one left by a process that DIED is closed and a new checkout opens.
    await admin.query(`UPDATE payment_attempt SET "createdAt" = now() - interval '5 minutes' WHERE reference = 'RAW-OPEN-1'`);
    const fresh = await gateway.initInvoicePayment(parent as never, INV4);
    expect(fresh.reused).toBe(false);
    const rows = await attempts(INV4);
    expect(rows.find((r) => r.reference === "RAW-OPEN-1")).toMatchObject({ status: "FAILED", failureReason: expect.stringMatching(/server stopped/) });
    expect(rows.find((r) => r.reference === fresh.reference)).toMatchObject({ status: "PENDING" });
    // Leave INV4 clean for the provider-failure case below.
    await admin.query(`DELETE FROM payment_attempt WHERE "invoiceId" = $1`, [INV4]);
  });

  it("the same Idempotency-Key is the same attempt — and on another invoice it is refused", async () => {
    const key = "click-" + randomUUID();
    const a = await gateway.initInvoicePayment(parent as never, INV3, { idempotencyKey: key });
    const b = await gateway.initInvoicePayment(parent as never, INV3, { idempotencyKey: key });
    expect(b).toMatchObject({ attemptId: a.attemptId, reused: true });
    await expect(gateway.initInvoicePayment(parent as never, INV4, { idempotencyKey: key })).rejects.toMatchObject({ status: 409 });
  });

  it("a provider that fails leaves a FAILED attempt saying why", async () => {
    paystack.initialize.mockRejectedValueOnce(new Error("Paystack: currency not enabled"));
    await expect(gateway.initInvoicePayment(parent as never, INV4)).rejects.toThrow(/currency not enabled/);
    expect((await attempts(INV4)).at(-1)).toMatchObject({ status: "FAILED", failureReason: "Paystack: currency not enabled", authorizationUrl: null });
  });

  it("the webhook settles the attempt by reference; a redelivery is not dispatched again", async () => {
    const ev = chargeEvent(ref1, INV1, 50_000, 900001);
    const raw = Buffer.from(JSON.stringify(ev));
    await gateway.handleWebhook(raw, "sig");
    const again = await gateway.handleWebhook(raw, "sig");
    expect(again).toMatchObject({ ok: true, duplicate: true });
    const pays = (await admin.query(`SELECT id, reference FROM payment WHERE "invoiceId" = $1`, [INV1])).rows;
    expect(pays).toEqual([expect.objectContaining({ reference: ref1 })]);
    const [att] = await attempts(INV1);
    expect(att).toMatchObject({ status: "SUCCEEDED", paymentId: pays[0].id });
    const evRow = (await admin.query(`SELECT status, "attemptCount", "providerEventId" FROM gateway_event WHERE reference = $1`, [ref1])).rows;
    expect(evRow).toEqual([{ status: "PROCESSED", attemptCount: 2, providerEventId: "charge.success:900001" }]);
    // The family can see what happened to their checkout.
    const seen = await gateway.listAttempts(parent as never, INV1);
    expect(seen.items[0]).toMatchObject({ status: "SUCCEEDED", payerName: "Parent", abandoned: false });
    await expect(gateway.listAttempts(other as never, INV1)).rejects.toMatchObject({ status: 404 });
  });

  it("a dispatch that throws is FAILED and still errors to the gateway; an operator's replay settles it", async () => {
    const [att] = await attempts(INV2);
    const ev = chargeEvent(att.reference, INV2, 50_000, 900002);
    await expect(
      events.process(
        { gateway: "PAYSTACK", eventType: ev.event, reference: ev.data.reference, schoolId: S, payload: ev, providerEventId: "charge.success:900002" },
        async () => {
          throw new Error("database briefly unavailable");
        },
      ),
    ).rejects.toThrow(/briefly unavailable/);
    const failed = (await admin.query(`SELECT id, status, "failureReason" FROM gateway_event WHERE "providerEventId" = 'charge.success:900002'`)).rows[0];
    expect(failed).toMatchObject({ status: "FAILED", failureReason: "database briefly unavailable" });
    expect((await admin.query(`SELECT count(*)::int AS n FROM payment WHERE "invoiceId" = $1`, [INV2])).rows[0].n).toBe(0);

    const list = await inbox.list({});
    expect(list.items.some((x) => x.id === failed.id && x.status === "FAILED")).toBe(true);
    const after = await inbox.replay(operator as never, failed.id);
    expect(after).toMatchObject({ status: "PROCESSED", attemptCount: 2 });
    expect((await attempts(INV2))[0]).toMatchObject({ status: "SUCCEEDED" });
    // Processed now: a second replay is refused, not run twice.
    await expect(inbox.replay(operator as never, failed.id)).rejects.toMatchObject({ status: 409 });
  });

  it("the Processed tab looks back 30 days; the work queue keeps a FAILED delivery however old", async () => {
    const old = (status: string, ref: string) =>
      admin.query(
        `INSERT INTO gateway_event (id,"schoolId",gateway,"eventType",reference,payload,"providerEventId",status,"lastAttemptAt","receivedAt")
         VALUES (gen_random_uuid(),$1,'PAYSTACK','charge.success',$2,'{}'::jsonb,$3,$4,now() - interval '40 days',now() - interval '40 days')`,
        [S, ref, "old:" + ref, status],
      );
    await old("PROCESSED", "OLD-PROCESSED-" + S);
    await old("FAILED", "OLD-FAILED-" + S);
    const processed = await inbox.list({ status: "PROCESSED" });
    expect(processed.items.some((x) => x.reference === "OLD-PROCESSED-" + S)).toBe(false);
    const attention = await inbox.list({});
    expect(attention.items.some((x) => x.reference === "OLD-FAILED-" + S)).toBe(true);
  });

  it("a checkout opened before the school registered its bank is NOT handed back after — it pays the platform", async () => {
    const INV5 = randomUUID();
    await admin.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","updatedAt")
       VALUES ($1,$2,$3,'PA-5','ISSUED','NGN',50000,now(),$4,now())`,
      [INV5, S, STUDENT, STAFF],
    );
    const before = await gateway.initInvoicePayment(parent as never, INV5);
    await admin.query(`UPDATE school SET "paystackSubaccountCode" = 'ACCT_routed' WHERE id = $1`, [S]);
    try {
      // Not handed back (it pays the platform), and not opened beside it either:
      // paying both would charge the family twice. The live one still settles —
      // as held money, because its own route says where it went.
      await expect(gateway.initInvoicePayment(parent as never, INV5)).rejects.toMatchObject({ status: 409 });
      await admin.query(`UPDATE payment_attempt SET "expiresAt" = now() - interval '1 minute' WHERE reference = $1`, [before.reference]);
      paystack.initialize.mockClear();
      const after = await gateway.initInvoicePayment(parent as never, INV5);
      expect(after.reference).not.toBe(before.reference);
      expect(paystack.initialize).toHaveBeenCalledWith(expect.objectContaining({ subaccount: "ACCT_routed" }));
      const routes = (await admin.query(`SELECT reference, "splitTo" FROM payment_attempt WHERE "invoiceId" = $1 ORDER BY "createdAt"`, [INV5])).rows;
      expect(routes).toEqual([
        { reference: before.reference, splitTo: "PLATFORM" },
        { reference: after.reference, splitTo: "ACCT_routed" },
      ]);
    } finally {
      await admin.query(`UPDATE school SET "paystackSubaccountCode" = NULL WHERE id = $1`, [S]);
    }
  });

  it("the app role records an OUTCOME and can never edit the EVIDENCE", async () => {
    const id = (await admin.query(`SELECT id FROM gateway_event WHERE "providerEventId" = 'charge.success:900001'`)).rows[0].id;
    await expect(app.query(`UPDATE gateway_event SET payload = '{}'::jsonb WHERE id = $1`, [id])).rejects.toMatchObject({ code: "42501" });
    await expect(app.query(`UPDATE gateway_event SET status = 'FAILED' WHERE id = $1`, [id])).rejects.toMatchObject({ code: "42501" });
    // With no tenant set, the app role still sees none of it.
    expect((await app.query(`SELECT count(*)::int AS n FROM gateway_event WHERE id = $1`, [id])).rows[0].n).toBe(0);
    // The narrow function is the only door, and it moves only PROCESSING rows.
    await app.query(`SELECT gateway_event_finish($1::uuid, false, 'tamper')`, [id]);
    expect((await admin.query(`SELECT status FROM gateway_event WHERE id = $1`, [id])).rows[0].status).toBe("PROCESSED");
  });
});
