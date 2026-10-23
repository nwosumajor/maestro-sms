// =============================================================================
// One checkout, several bills (finance stage 8b)
// =============================================================================
// Real Postgres, through the gateway service and the ONE settlement path:
//   1. a family starts one checkout for several of a child's bills — charged
//      their combined balance, named against the first, every bill recorded on
//      the attempt; the same request is handed back, never a second checkout;
//   2. refused, naming the bill: another currency, another pupil's bill, a bill
//      not open, a bill with nothing left, one bill only;
//   3. the webhook spreads the money in the order chosen, every bill PAID, one
//      payment, one receipt; a replay posts nothing;
//   4. a bill paid by somebody else meanwhile takes nothing — the money it would
//      have taken is an overpayment on the first open bill and finance is told;
//   5. a bill cancelled meanwhile takes nothing and STAYS cancelled;
//   6. verify-on-return settles a spread checkout the same way;
//   7. what a checkout covers cannot be rewritten once it opens.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "pay-across-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { NotificationService } from "../../src/notifications/notification.service";
import { InvoiceSettlementService } from "../../src/fees/settlement.service";
import { PaymentGatewayService } from "../../src/fees/payment-gateway.service";
import { GatewayEventService } from "../../src/payments/gateway-event.service";
import { invoiceSealFields, sealCheckout } from "../../src/payments/checkout-seal";
import type { PaystackEvent } from "../../src/payments/paystack.service";
import { ensureSystemActor } from "../support/system-actor";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("one checkout, several bills (real Postgres)", () => {
  let admin: Pool;
  let app: Pool;
  let gateway: PaymentGatewayService;
  const S = randomUUID();
  const STAFF = randomUUID();
  const MUM = randomUUID();
  const ADA = randomUUID();
  const OTHER_KID = randomUUID();
  const mum = { schoolId: S, userId: MUM, roles: ["parent"], permissions: ["fee.read"] };
  let urlN = 0;
  const verified = new Map<string, { status: string; amountMinor: number; currency: string; metadata: Record<string, unknown> }>();
  const paystack = {
    isConfigured: () => true,
    initialize: jest.fn(async (_x: { amountMinor: number; callbackUrl?: string }) => ({ authorizationUrl: `https://checkout.test/${++urlN}` })),
    verify: (raw: Buffer | undefined) => (raw ? (JSON.parse(raw.toString()) as PaystackEvent) : null),
    verifyTransaction: async (ref: string) => verified.get(ref) ?? null,
  };

  const bill = async (ref: string, total: number, opts: { currency?: string; student?: string; status?: string; due?: string } = {}) => {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,$9,now())`,
      [id, S, opts.student ?? ADA, ref, opts.status ?? "ISSUED", opts.currency ?? "NGN", total, opts.due ?? "2026-09-01", STAFF],
    );
    return id;
  };
  const meta = (reference: string, invoiceId: string, amount: number) => ({
    kind: "invoice",
    invoiceId,
    schoolId: S,
    payerId: MUM,
    invoiceAmountMinor: amount,
    platformFeeMinor: 0,
    feeBearer: "PARENT",
    seal: sealCheckout(invoiceSealFields({ reference, invoiceId, schoolId: S, payerId: MUM, invoiceAmountMinor: amount, platformFeeMinor: 0, chargedMinor: amount, currency: "NGN" })),
  });
  const webhook = (reference: string, invoiceId: string, amount: number) =>
    gateway.handleWebhook(Buffer.from(JSON.stringify({ event: "charge.success", data: { id: Math.floor(Math.random() * 1e9), reference, amount, currency: "NGN", metadata: meta(reference, invoiceId, amount) } })), "sig");
  const state = async (ids: string[]) =>
    Object.fromEntries(
      (await admin.query(
        `SELECT i.id, i.status, COALESCE((SELECT SUM(a."amountMinor") FROM payment_allocation a WHERE a."invoiceId" = i.id), 0)::int AS paid FROM invoice i WHERE i.id = ANY($1)`,
        [ids],
      )).rows.map((r: { id: string; status: string; paid: number }) => [r.id, { status: r.status, paid: r.paid }]),
    );

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    app = new Pool({ connectionString: APP_URL });
    await admin.query(`INSERT INTO school (id,name,slug,status,currency,"updatedAt") VALUES ($1,'Across',$2,'ACTIVE','NGN',now())`, [S, "pacr-" + S.slice(0, 8)]);
    for (const [u, n] of [[STAFF, "Bursar"], [MUM, "Mrs Obi"], [ADA, "Ada Obi"], [OTHER_KID, "Chidi"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, S, `${u}@pacr.test`, n]);
    }
    await admin.query(`INSERT INTO parent_child (id,"schoolId","parentId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, MUM, ADA]);
    // The finance office, so an overpayment has somebody to tell.
    const bursarRole = ((await admin.query(`INSERT INTO role (id,name) VALUES (gen_random_uuid(),'bursar') ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name RETURNING id`)).rows[0] as { id: string }).id;
    await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, STAFF, bursarRole]);
    await ensureSystemActor(admin);
    const tenant = new PrismaTenantService() as never;
    const audit = new AuditLogService();
    const notifications = new NotificationService(tenant, audit, { add: jest.fn() } as never);
    const settlement = new InvoiceSettlementService(tenant, audit, notifications, { isActive: async () => true } as never);
    gateway = new PaymentGatewayService(
      tenant, audit, paystack as never, {} as never, { client: null } as never, notifications,
      { effective: async () => ({ bearer: "PARENT", flatMinor: 0, bp: 0, capMinor: null }) } as never,
      {} as never, {} as never, {} as never, new GatewayEventService(), settlement, {} as never, {} as never,
      { isConfigured: () => false } as never,
      { forSchool: async () => ({ country: "NG", currency: "NGN" }) } as never,
    );
  });

  afterAll(async () => {
    const q = (sql: string) => admin.query(sql, [S]);
    await admin.query(`DELETE FROM gateway_event WHERE "schoolId" = $1 OR payload::text LIKE $2`, [S, `%${S}%`]);
    for (const t of ["notification_delivery", "notification", "audit_log", "payment_attempt", "receipt", "document_sequence", "payment_allocation", "payment", "invoice", "parent_child", "user_role"]) await q(`DELETE FROM ${t} WHERE "schoolId" = $1`);
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1 AND id <> '00000000-0000-0000-0000-000000000000'`, [S]);
    await q(`DELETE FROM school WHERE id = $1`);
    await app.end();
    await admin.end();
    await prisma.$disconnect();
  });

  let tuition = "";
  let books = "";
  let first: { reference: string; chargedMinor: number };

  it("starts ONE checkout for the bills chosen — their combined balance, every bill recorded — and hands the same one back", async () => {
    tuition = await bill("AC-TUITION", 50_000, { due: "2026-09-01" });
    books = await bill("AC-BOOKS", 30_000, { due: "2026-10-01" });
    // Books FIRST: the order the family chose is the order it is paid.
    const r = await gateway.initAcrossPayment(mum as never, ADA, [books, tuition]);
    expect(r).toMatchObject({ invoiceAmountMinor: 80_000, chargedMinor: 80_000, reused: false });
    expect(paystack.initialize).toHaveBeenLastCalledWith(
      expect.objectContaining({ amountMinor: 80_000, metadata: expect.objectContaining({ invoiceId: books }), callbackUrl: expect.stringContaining(`/fees/${books}?verify=1&across=2`) }),
    );
    const [row] = (await admin.query(`SELECT "invoiceId", "spreadInvoiceIds" FROM payment_attempt WHERE reference = $1`, [r.reference])).rows;
    expect(row).toEqual({ invoiceId: books, spreadInvoiceIds: [books, tuition] });
    const again = await gateway.initAcrossPayment(mum as never, ADA, [books, tuition]);
    expect(again).toMatchObject({ reference: r.reference, reused: true });
    // A checkout for ONE of them is not this one — never handed back for it —
    // and it is not opened beside it either: a provider's link cannot be
    // withdrawn, so two live links over one bill are two ways to pay it twice.
    await expect(gateway.initInvoicePayment(mum as never, books)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/already have a card payment open that covers this bill/) });
    // Nor one over a different set that includes it, in either order.
    await expect(gateway.initAcrossPayment(mum as never, ADA, [tuition, books])).rejects.toMatchObject({ status: 409 });
    first = { reference: r.reference, chargedMinor: r.chargedMinor };
  });

  it("refuses, naming the bill: another currency, another pupil's bill, a bill not open, nothing left, one bill", async () => {
    const usd = await bill("AC-USD", 1_000, { currency: "USD" });
    const theirs = await bill("AC-THEIRS", 1_000, { student: OTHER_KID });
    const draft = await bill("AC-DRAFT", 1_000, { status: "DRAFT" });
    await expect(gateway.initAcrossPayment(mum as never, ADA, [books, usd])).rejects.toMatchObject({ status: 400, message: expect.stringContaining("AC-USD") });
    await expect(gateway.initAcrossPayment(mum as never, ADA, [books, theirs])).rejects.toMatchObject({ status: 404 });
    await expect(gateway.initAcrossPayment(mum as never, ADA, [books, draft])).rejects.toMatchObject({ status: 400, message: expect.stringContaining("AC-DRAFT") });
    await expect(gateway.initAcrossPayment(mum as never, ADA, [books])).rejects.toMatchObject({ status: 400 });
    await expect(gateway.initAcrossPayment(mum as never, ADA, [books, books])).rejects.toMatchObject({ status: 400 });
    // Another family's child entirely: 404, never "not yours".
    await expect(gateway.initAcrossPayment(mum as never, OTHER_KID, [theirs, books])).rejects.toMatchObject({ status: 404 });
  });

  it("the webhook spreads it in the order chosen — every bill PAID, one payment — and a replay posts nothing", async () => {
    await webhook(first.reference, books, first.chargedMinor);
    expect(await state([books, tuition])).toEqual({ [books]: { status: "PAID", paid: 30_000 }, [tuition]: { status: "PAID", paid: 50_000 } });
    const pays = (await admin.query(`SELECT "invoiceId", "amountMinor" FROM payment WHERE reference = $1`, [first.reference])).rows;
    expect(pays).toEqual([{ invoiceId: books, amountMinor: 80_000 }]);
    expect((await admin.query(`SELECT count(*)::int AS n FROM receipt WHERE "paymentId" IN (SELECT id FROM payment WHERE reference = $1)`, [first.reference])).rows[0].n).toBe(1);
    expect((await admin.query(`SELECT status FROM payment_attempt WHERE reference = $1`, [first.reference])).rows[0].status).toBe("SUCCEEDED");
    await webhook(first.reference, books, first.chargedMinor);
    expect((await admin.query(`SELECT count(*)::int AS n FROM payment WHERE reference = $1`, [first.reference])).rows[0].n).toBe(1);
  });

  it("a bill paid by somebody else meanwhile takes nothing — the rest is an overpayment on the first open bill, and finance is told", async () => {
    const trip = await bill("AC-TRIP", 20_000);
    const uniform = await bill("AC-UNIFORM", 15_000);
    const r = await gateway.initAcrossPayment(mum as never, ADA, [trip, uniform]);
    // The uniform is paid at the desk while the card page is open.
    await admin.query(
      `WITH p AS (INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,"recordedById",status) VALUES (gen_random_uuid(),$1,$2,15000,'CASH',$3,'POSTED') RETURNING id)
       INSERT INTO payment_allocation (id,"schoolId","paymentId","invoiceId","amountMinor","allocatedById") SELECT gen_random_uuid(),$1,p.id,$2,15000,$3 FROM p`,
      [S, uniform, STAFF],
    );
    await admin.query(`UPDATE invoice SET status = 'PAID' WHERE id = $1`, [uniform]);
    await webhook(r.reference, trip, 35_000);
    expect(await state([trip, uniform])).toEqual({ [trip]: { status: "PAID", paid: 35_000 }, [uniform]: { status: "PAID", paid: 15_000 } });
    const told = (await admin.query(`SELECT count(*)::int AS n FROM notification WHERE "schoolId" = $1 AND "recipientId" = $2 AND title LIKE 'Overpayment%'`, [S, STAFF])).rows[0].n;
    expect(told).toBeGreaterThanOrEqual(1);
  });

  it("a bill cancelled meanwhile takes nothing and STAYS cancelled", async () => {
    const fees = await bill("AC-FEES", 40_000);
    const club = await bill("AC-CLUB", 5_000);
    const r = await gateway.initAcrossPayment(mum as never, ADA, [fees, club]);
    await admin.query(`UPDATE invoice SET status = 'CANCELLED', "cancelledAt" = now() WHERE id = $1`, [fees]);
    await webhook(r.reference, fees, 45_000);
    // The club fee is paid; the rest has nowhere open to go but the club bill.
    expect(await state([fees, club])).toEqual({ [fees]: { status: "CANCELLED", paid: 0 }, [club]: { status: "PAID", paid: 45_000 } });
    const pay = (await admin.query(`SELECT "invoiceId" FROM payment WHERE reference = $1`, [r.reference])).rows[0];
    expect(pay.invoiceId).toBe(club);
    // A replay names the CANCELLED bill again; the money sits on the club bill —
    // the duplicate is recognised across every bill the checkout covered.
    await webhook(r.reference, fees, 45_000);
    expect((await admin.query(`SELECT count(*)::int AS n FROM payment WHERE reference = $1`, [r.reference])).rows[0].n).toBe(1);
    // …and as a DUPLICATE, not a refusal: a replay must not alert finance that
    // a payment "could not be applied" when it was applied the first time.
    const refused = (await admin.query(`SELECT count(*)::int AS n FROM notification WHERE "schoolId" = $1 AND data::text LIKE $2 AND type = 'OPERATOR_ALERT'`, [S, `%${r.reference}%`])).rows[0].n;
    expect(refused).toBe(0);
  });

  it("verify-on-return settles a spread checkout the same way", async () => {
    const term = await bill("AC-TERM", 12_000);
    const lab = await bill("AC-LAB", 8_000);
    const r = await gateway.initAcrossPayment(mum as never, ADA, [lab, term]);
    verified.set(r.reference, { status: "success", amountMinor: 20_000, currency: "NGN", metadata: meta(r.reference, lab, 20_000) });
    await expect(gateway.confirmInvoicePayment(mum as never, lab, r.reference)).resolves.toMatchObject({ status: "posted" });
    expect(await state([term, lab])).toEqual({ [term]: { status: "PAID", paid: 12_000 }, [lab]: { status: "PAID", paid: 8_000 } });
    await expect(gateway.confirmInvoicePayment(mum as never, lab, r.reference)).resolves.toMatchObject({ status: "already_recorded" });
  });

  it("what a checkout covers cannot be rewritten once it opens", async () => {
    const c = await app.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SELECT set_config('app.current_school_id', $1, true)`, [S]);
      await expect(c.query(`UPDATE payment_attempt SET "spreadInvoiceIds" = '{}' WHERE reference = $1`, [first.reference])).rejects.toMatchObject({ code: "23514" });
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }
  });
});
