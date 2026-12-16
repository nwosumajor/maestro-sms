// =============================================================================
// Platform finance, against a real Postgres
// =============================================================================
// The rollup reads five ledgers with raw SQL and the page orders and pages by a
// margin computed IN SQL, so neither can be trusted from a double. This drives
// both against real rows:
//
//  - one month's income, usage and cost land on the right school, in the right
//    currency, at the stated rates;
//  - a month that has ended is FROZEN — a later rate change does not move it —
//    except a month closed before any rate card existed, which is restated once;
//  - the hosting bill is shared out so the parts add up to the bill exactly;
//  - the page's SQL margin agrees with `financeLine`, its counts cover every
//    school and not just the page, and a search narrows the list only.
//
// The rollup is fleet-wide and other suites leave schools in this database, so
// figures are asserted on THIS suite's schools; the finance tables themselves
// belong to this suite alone and are emptied at both ends. Needs
// TEST_ADMIN_URL — `pnpm --filter @sms/api test:db` supplies it.
// =============================================================================

import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { PrismaClient } from "@sms/db";
import { financeLine, type PlatformCostRates } from "@sms/types";
import { withAllocation } from "../support/posted-payment";
import { ensureRoles } from "../support/ensure-roles";
import { addMonths, monthFraction, monthStart } from "../../src/operator/finance-math";
import { PlatformFinanceService } from "../../src/operator/platform-finance.service";
import type { Principal } from "../../src/integrity/integrity.foundation";

const ADMIN_URL = process.env.TEST_ADMIN_URL;
const APP_URL = process.env.TEST_DATABASE_URL;
const d = ADMIN_URL ? describe : describe.skip;

class ClockedFinance extends PlatformFinanceService {
  at = new Date();
  protected now(): Date {
    return this.at;
  }
}

d("platform finance (real Postgres)", () => {
  let admin: Pool;
  let client: PrismaClient;
  let svc: ClockedFinance;
  const audit = { record: jest.fn() };

  const S1 = randomUUID(); // pays, and is messaged
  const S2 = randomUUID(); // pays nothing, costs something
  const TAG = `FIN-${S1.slice(0, 8)}`;
  const STAFF = randomUUID();
  const PUPILS1 = [randomUUID(), randomUUID(), randomUUID()];
  const PUPILS2 = [randomUUID()];
  const INVOICE = randomUUID();
  const operator: Principal = { schoolId: S1, userId: STAFF, roles: ["super_admin"], permissions: [] };

  // The rows below are stamped inside M0; T0 is later the same month and T1 is
  // in the month after, by which time M0 has ended.
  const realNow = new Date();
  const M0 = monthStart(realNow);
  const STAMP = new Date(M0.getTime() + 60_000);
  const T0 = new Date(M0.getTime() + 10 * 24 * 3_600_000);
  const T1 = new Date(addMonths(M0, 1).getTime() + 24 * 3_600_000);

  const RATES: PlatformCostRates = {
    smsPer1000Minor: 400_000,
    whatsappPer1000Minor: 0,
    emailPer1000Minor: 6_000,
    storagePerGbMonthMinor: 0,
    infraMonthlyMinor: 9_000_001,
    gatewayFees: [{ currency: "NGN", percentBp: 150, flatMinor: 10_000, capMinor: 200_000 }],
  };

  const user = async (id: string, school: string, role: string) => {
    await admin.query(
      `INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,'FIN','x',now())`,
      [id, school, `${id}@fin.test`],
    );
    await admin.query(
      `INSERT INTO user_role (id,"schoolId","userId","roleId") SELECT $1,$2,$3,id FROM role WHERE name = $4`,
      [randomUUID(), school, id, role],
    );
  };
  const delivery = async (school: string, recipient: string, channel: string, status: string) => {
    const n = randomUUID();
    await admin.query(
      `INSERT INTO notification (id,"schoolId","recipientId",type,title,body,"createdAt","updatedAt") VALUES ($1,$2,$3,'GENERAL','t','b',$4,$4)`,
      [n, school, recipient, STAMP],
    );
    await admin.query(
      `INSERT INTO notification_delivery (id,"schoolId","notificationId",channel,status,"createdAt","updatedAt")
       VALUES ($1,$2,$3,$4::"NotificationChannel",$5::"NotificationDeliveryStatus",$6,$6)`,
      [randomUUID(), school, n, channel, status, STAMP],
    );
  };
  const mine = (month: Date, school: string, currency = "NGN") =>
    client.platformFinanceMonth.findUnique({ where: { schoolId_month_currency: { schoolId: school, month, currency } } });
  const wipe = async () => {
    await admin.query(`DELETE FROM platform_finance_month`);
    await admin.query(`DELETE FROM platform_finance_month_state`);
    await admin.query(`DELETE FROM platform_cost_config`);
  };

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    client = new PrismaClient({ datasourceUrl: ADMIN_URL });
    await ensureRoles(admin, ["teacher", "student"]);
    await wipe();
    for (const [s, n] of [[S1, `${TAG} One`], [S2, `${TAG} Two`]]) {
      // Created before M0, so both schools are in every month this suite reads.
      await admin.query(`INSERT INTO school (id,name,slug,"createdAt","updatedAt") VALUES ($1,$2,$3,$4,now())`, [
        s, n, `fin-${s}`, addMonths(M0, -2),
      ]);
    }
    await user(STAFF, S1, "teacher");
    for (const p of PUPILS1) await user(p, S1, "student");
    for (const p of PUPILS2) await user(p, S2, "student");

    // S1: two subscription charges (one PENDING, which is not income), one
    // charge in another currency, one credit bundle.
    const sub = (school: string, amount: number, currency: string, status: string) =>
      admin.query(
        `INSERT INTO platform_subscription_payment (id,"schoolId",plan,"billingCycle",seats,"amountMinor",currency,reference,status,"initiatedById","createdAt","updatedAt")
         VALUES ($1,$2,'STANDARD','TERM',3,$3,$4,$5,$6,$7,$8,$8)`,
        [randomUUID(), school, amount, currency, `fin-${randomUUID()}`, status, STAFF, STAMP],
      );
    await sub(S1, 1_000_000, "NGN", "PAID");
    await sub(S1, 2_000_000, "NGN", "PAID");
    await sub(S1, 7_777_777, "NGN", "PENDING");
    await sub(S1, 10_000, "USD", "PAID");
    await admin.query(
      `INSERT INTO message_credit_entry (id,"schoolId","deltaCredits",reason,"amountMinor",currency,"createdAt") VALUES ($1,$2,500,'PURCHASE',500000,'NGN',$3)`,
      [randomUUID(), S1, STAMP],
    );
    // A SEND row carries no money and must not be read as a sale.
    await admin.query(
      `INSERT INTO message_credit_entry (id,"schoolId","deltaCredits",reason,channel,"createdAt") VALUES ($1,$2,-1,'SEND','SMS',$3)`,
      [randomUUID(), S1, STAMP],
    );

    // S1: take-rate on one online payment; a payment with no fee earns nothing.
    await admin.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,"dueDate","createdById","totalMinor",status,currency,"updatedAt")
       VALUES ($1,$2,$3,$4,now()::date,$5,10000000,'PARTIALLY_PAID'::"InvoiceStatus",'NGN',now())`,
      [INVOICE, S1, PUPILS1[0], `${TAG}-INV`, STAFF],
    );
    const pay = (amount: number, fee: number) =>
      admin.query(
        withAllocation(`INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,"recordedById",kind,status,"platformFeeMinor","createdAt")
         VALUES ($1,$2,$3,$4,'CARD',$5,'PAYMENT'::"PaymentKind",'POSTED'::"PaymentStatus",$6,$7)`),
        [randomUUID(), S1, INVOICE, amount, STAFF, fee, STAMP],
      );
    await pay(2_000_000, 30_000);
    await pay(1_000_000, 0);

    // Deliveries: S1 two SMS + one email SENT, one SMS FAILED (cost nothing),
    // one PUSH (costs nothing). S2 three SMS.
    await delivery(S1, PUPILS1[0], "SMS", "SENT");
    await delivery(S1, PUPILS1[1], "SMS", "SENT");
    await delivery(S1, PUPILS1[2], "EMAIL", "SENT");
    await delivery(S1, PUPILS1[0], "SMS", "FAILED");
    await delivery(S1, PUPILS1[0], "PUSH", "SENT");
    for (let i = 0; i < 3; i++) await delivery(S2, PUPILS2[0], "SMS", "SENT");

    svc = new ClockedFinance(
      { runAsTenant: (_c: unknown, fn: (tx: unknown) => unknown) => fn({}) } as never,
      audit as never,
      { client } as never,
    );
  });

  afterAll(async () => {
    const ids = [[S1, S2]];
    await wipe();
    await admin.query(`DELETE FROM notification_delivery WHERE "schoolId" = ANY($1)`, ids);
    await admin.query(`DELETE FROM notification WHERE "schoolId" = ANY($1)`, ids);
    await admin.query(`DELETE FROM message_credit_entry WHERE "schoolId" = ANY($1)`, ids);
    await admin.query(`DELETE FROM platform_subscription_payment WHERE "schoolId" = ANY($1)`, ids);
    await admin.query(`DELETE FROM payment_allocation WHERE "paymentId" IN (SELECT id FROM payment WHERE "schoolId" = ANY($1))`, ids);
    await admin.query(`DELETE FROM payment WHERE "schoolId" = ANY($1)`, ids);
    await admin.query(`DELETE FROM invoice WHERE "schoolId" = ANY($1)`, ids);
    await admin.query(`DELETE FROM user_role WHERE "schoolId" = ANY($1)`, ids);
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = ANY($1)`, ids);
    await admin.query(`DELETE FROM school WHERE id = ANY($1)`, ids);
    await client.$disconnect();
    await admin.end();
  });

  it("before any run the page says nothing has been computed, not that nothing happened", async () => {
    svc.at = T0;
    const o = await svc.overview(operator, { window: 3 });
    expect(o.computedAt).toBeNull();
    expect(o.monthsComputed).toBe(0);
    expect(o.rates.updatedAt).toBeNull();
    expect(o.schools.total).toBe(0);
  });

  it("the first run backfills twelve months and records income with no rate card as zero cost", async () => {
    svc.at = T0;
    const r = await svc.rollup("MANUAL");
    expect(r.failed).toBe(0);
    expect(r.months).toBe(12);
    expect(r.skipped).toBe(0);

    const s1 = (await mine(M0, S1))!;
    expect(Number(s1.subscriptionMinor)).toBe(3_000_000); // the PENDING charge is not income
    expect(s1.subscriptionPayments).toBe(2);
    expect(Number(s1.creditSalesMinor)).toBe(500_000); // the SEND row is not a sale
    expect(s1.creditPurchases).toBe(1);
    expect(Number(s1.takeRateMinor)).toBe(30_000);
    expect(s1.takeRatePayments).toBe(1); // the fee-less payment earned nothing
    expect(s1.pupils).toBe(3);
    expect([s1.smsCount, s1.whatsappCount, s1.emailCount]).toEqual([2, 0, 1]); // FAILED and PUSH not counted
    expect(Number(s1.gatewayFeeMinor) + Number(s1.messagingCostMinor) + Number(s1.infraCostMinor)).toBe(0);

    // Another currency sits on its own row and is not added to the naira one.
    const usd = (await mine(M0, S1, "USD"))!;
    expect(Number(usd.subscriptionMinor)).toBe(10_000);

    // A school that paid nothing still has a row — that is how it can be found.
    const s2 = (await mine(M0, S2))!;
    expect(Number(s2.subscriptionMinor)).toBe(0);
    expect(s2.smsCount).toBe(3);
    expect(s2.pupils).toBe(1);

    // Nothing was written into a month the activity did not happen in.
    const before = (await mine(addMonths(M0, -1), S1))!;
    expect(Number(before.subscriptionMinor)).toBe(0);
    expect(before.smsCount).toBe(0);

    const state = await client.platformFinanceMonthState.findUnique({ where: { month: M0 } });
    expect(state?.closedAt).toBeNull(); // still running
    expect(state?.ratesAt).toBeNull();
  });

  it("a month that ended with NO rate card is restated once a card exists", async () => {
    svc.at = T1;
    await svc.rollup("SCHEDULED"); // closes M0 at zero cost
    expect((await client.platformFinanceMonthState.findUnique({ where: { month: M0 } }))?.closedAt).not.toBeNull();
    expect(Number((await mine(M0, S1))!.messagingCostMinor)).toBe(0);

    const saved = await svc.setRates(operator, RATES);
    expect(saved.updatedAt).not.toBeNull();
    expect(saved.gatewayFees).toEqual(RATES.gatewayFees);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "operator.platform_costs.update", actorId: STAFF }),
      expect.anything(),
    );

    const r = await svc.rollup("MANUAL");
    expect(r.failed).toBe(0);
    const s1 = (await mine(M0, S1))!;
    // 1.5% + 10,000 on each charge: 25,000 + 40,000 on the two subscription
    // charges, 17,500 on the credit bundle. None on the take-rate.
    expect(Number(s1.gatewayFeeMinor)).toBe(82_500);
    // 2 SMS at 400,000 per thousand = 800; 1 email at 6,000 per thousand = 6.
    expect(Number(s1.messagingCostMinor)).toBe(806);
    expect(Number((await mine(M0, S2))!.messagingCostMinor)).toBe(1_200);
    expect(Number((await mine(M0, S1, "USD"))!.gatewayFeeMinor)).toBe(0); // no USD rate stated
  });

  it("the hosting bill is shared out so the parts add up to the bill exactly", async () => {
    const [{ total, schools }] = (
      await admin.query(`SELECT COALESCE(SUM("infraCostMinor"),0)::float8 AS total, count(*)::int AS schools FROM platform_finance_month WHERE month = $1 AND currency = 'NGN'`, [M0])
    ).rows;
    expect(schools).toBeGreaterThanOrEqual(2);
    expect(Number(total)).toBe(RATES.infraMonthlyMinor); // M0 has ended: the whole bill
    // The running month carries only the part of the bill that has elapsed.
    const M1 = addMonths(M0, 1);
    const [{ total: running }] = (
      await admin.query(`SELECT COALESCE(SUM("infraCostMinor"),0)::float8 AS total FROM platform_finance_month WHERE month = $1 AND currency = 'NGN'`, [M1])
    ).rows;
    expect(Number(running)).toBe(Math.round(RATES.infraMonthlyMinor * monthFraction(M1, T1)));
    // Three pupils against one: S1 carries three times S2's share, to the unit.
    const a = Number((await mine(M0, S1))!.infraCostMinor);
    const b = Number((await mine(M0, S2))!.infraCostMinor);
    expect(a).toBeGreaterThan(0);
    expect(Math.abs(a - 3 * b)).toBeLessThanOrEqual(3);
  });

  it("a closed month is FROZEN: a later rate change moves the running month only", async () => {
    const frozen = (await mine(M0, S1))!;
    const M1 = addMonths(M0, 1);
    await svc.setRates(operator, { ...RATES, smsPer1000Minor: 9_000_000, infraMonthlyMinor: 90_000_000 });
    const r = await svc.rollup("MANUAL");
    expect(r.failed).toBe(0);
    expect(r.months).toBe(1); // the running month
    expect(r.skipped).toBe(11);

    const after = (await mine(M0, S1))!;
    expect(Number(after.messagingCostMinor)).toBe(Number(frozen.messagingCostMinor));
    expect(Number(after.infraCostMinor)).toBe(Number(frozen.infraCostMinor));
    const [{ total }] = (
      await admin.query(`SELECT COALESCE(SUM("infraCostMinor"),0)::float8 AS total FROM platform_finance_month WHERE month = $1 AND currency = 'NGN'`, [M1])
    ).rows;
    expect(Number(total)).toBe(Math.round(90_000_000 * monthFraction(M1, T1)));
  });

  it("a run replaces a month's rows rather than adding to them", async () => {
    const M1 = addMonths(M0, 1);
    // THIS suite's schools only. The rollup walks the whole fleet, and other
    // suites create and delete schools in parallel on the same database, so a
    // fleet-wide count moved between the two reads (4 -> 6 in CI) while the
    // property — a re-run REPLACES rather than adds — held for every school.
    const count = async () =>
      (await admin.query(`SELECT count(*)::int AS n FROM platform_finance_month WHERE month = $1 AND "schoolId" = ANY($2::uuid[])`, [M1, [S1, S2]])).rows[0].n;
    const before = await count();
    expect(before).toBeGreaterThan(0); // a count of nothing proves nothing
    await svc.rollup("MANUAL");
    expect(await count()).toBe(before);
  });

  it("the page: totals, per-school rows and the SQL margin agree with financeLine", async () => {
    svc.at = T1;
    const o = await svc.overview(operator, { window: 3, q: TAG, sort: "margin_asc" });
    expect(o.window).toBe(3);
    expect(o.from.getTime()).toBe(addMonths(M0, -1).getTime());
    expect(o.monthsComputed).toBe(3);
    expect(o.computedAt).not.toBeNull();
    expect(o.trend.map((m) => m.closed)).toEqual([true, true, false]);

    // The search narrows the LIST to this suite's two schools…
    expect(o.schools.total).toBe(2);
    expect(o.schools.rows.map((r) => r.schoolId).sort()).toEqual([S1, S2].sort());
    // …and never the counts above it, which cover every school in the window.
    expect(o.totals.schools).toBeGreaterThanOrEqual(2);
    const unsearched = await svc.overview(operator, { window: 3 });
    expect(unsearched.totals.schools).toBe(o.totals.schools);
    expect(unsearched.lossMaking).toBe(o.lossMaking);
    expect(unsearched.totals.marginMinor).toBe(o.totals.marginMinor);

    for (const r of o.schools.rows) {
      const l = financeLine(r);
      expect(r.incomeMinor).toBe(l.incomeMinor);
      expect(r.costMinor).toBe(l.costMinor);
      expect(r.marginMinor).toBe(l.marginMinor);
    }
    // Worst first, by the margin the rows themselves carry — the ORDER is
    // computed in SQL and the figures in Node, so this is the agreement check.
    // (Which school leads depends on how the hosting bill falls across every
    // school in this database, so the order is asserted, not a name.)
    const margins = o.schools.rows.map((r) => r.marginMinor);
    expect(margins).toEqual([...margins].sort((x, y) => x - y));
    expect(margins[0]).not.toBe(margins[1]);
    const best = await svc.overview(operator, { window: 3, q: TAG, sort: "margin_desc" });
    expect(best.schools.rows.map((r) => r.marginMinor)).toEqual([...margins].reverse());
    // S2 pays nothing and is messaged, so at least one school runs at a loss.
    expect(o.schools.rows.find((r) => r.schoolId === S2)!.marginMinor).toBeLessThan(0);
    expect(o.lossMaking).toBeGreaterThanOrEqual(1);

    const s1 = o.schools.rows.find((r) => r.schoolId === S1)!;
    expect(s1.subscriptionMinor).toBe(3_000_000);
    expect(s1.takeRateMinor).toBe(30_000);
    expect(s1.creditSalesMinor).toBe(500_000);
    expect(s1.pupils).toBe(3);
    expect(s1.messages).toBe(3);

    // The trend's months sum to the totals above them.
    const sum = (k: "incomeMinor" | "costMinor" | "marginMinor") => o.trend.reduce((n, m) => n + m[k], 0);
    expect(o.totals.incomeMinor).toBe(sum("incomeMinor"));
    expect(o.totals.costMinor).toBe(sum("costMinor"));
    expect(o.totals.marginMinor).toBe(o.totals.incomeMinor - o.totals.costMinor);

    // Other currencies are reported apart and are in neither total.
    const usd = o.otherCurrencies.find((c) => c.currency === "USD")!;
    expect(usd.subscriptionMinor).toBeGreaterThanOrEqual(10_000);
    expect(o.schools.rows.find((r) => r.schoolId === S1)!.incomeMinor).toBe(3_530_000);

    // S1 paid in the window and has no subscription row: lapsed, by definition.
    expect(o.retention.paidInWindow).toBeGreaterThanOrEqual(1);
    expect(o.retention.lapsedNow).toBeGreaterThanOrEqual(1);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: "operator.finance.view" }), expect.anything());
  });

  it("a name's own % and _ are characters, not wildcards", async () => {
    const o = await svc.overview(operator, { window: 3, q: "%" });
    expect(o.schools.rows.every((r) => r.name.includes("%"))).toBe(true);
  });

  it("the window bounds what is read", async () => {
    svc.at = T1;
    const one = await svc.overview(operator, { window: 1, q: TAG });
    // M0's income is outside a one-month window that began in M1.
    expect(one.schools.rows.find((r) => r.schoolId === S1)!.subscriptionMinor).toBe(0);
    expect(one.trend).toHaveLength(1);
  });

  // A school can be PURGED while the rollup runs (in CI, suites delete their
  // schools beside this one). Its row failed the foreign key and the WHOLE
  // month with it. Now a school already gone is skipped and the month saves.
  it("a school removed during the run is skipped, not the whole month", async () => {
    const gone = randomUUID();
    const row = (schoolId: string) => ({
      schoolId, currency: "NGN", pupils: 1, subscriptionMinor: 0, subscriptionPayments: 0, takeRateMinor: 0, takeRatePayments: 0,
      creditSalesMinor: 0, creditPurchases: 0, gatewayFeeMinor: 0, commissionMinor: 0, smsCount: 0, whatsappCount: 0, emailCount: 0,
      messagingCostMinor: 0, storageBytes: 0, storageCostMinor: 0, infraCostMinor: 0,
    });
    const month = addMonths(M0, -11);
    const write = (svc as unknown as { writeMonth: (c: PrismaClient, m: Date, r: unknown[], meta: unknown) => Promise<void> }).writeMonth.bind(svc);
    await expect(write(client, month, [row(S1), row(gone)], { now: new Date(), closed: true, ratesAt: null, schools: 2 })).resolves.toBeUndefined();
    const written = await client.platformFinanceMonth.findMany({ where: { month }, select: { schoolId: true } });
    expect(written.map((w) => w.schoolId)).toEqual([S1]);
  });

  it("refuses a rate card it cannot mean", async () => {
    await expect(svc.setRates(operator, { ...RATES, smsPer1000Minor: -1 })).rejects.toThrow(/whole number/);
    await expect(svc.setRates(operator, { ...RATES, gatewayFees: [{ currency: "XXX", percentBp: 1, flatMinor: 0, capMinor: null }] })).rejects.toThrow(/not a currency/);
    await expect(
      svc.setRates(operator, { ...RATES, gatewayFees: [RATES.gatewayFees[0], RATES.gatewayFees[0]] }),
    ).rejects.toThrow(/twice/);
    await expect(svc.setRates(operator, { ...RATES, gatewayFees: [{ ...RATES.gatewayFees[0], percentBp: 5_000 }] })).rejects.toThrow(/percentBp/);
  });

  (APP_URL ? it : it.skip)("the app role can read none of it, even inside a school's own context", async () => {
    const app = new Pool({ connectionString: APP_URL });
    try {
      for (const t of ["platform_finance_month", "platform_finance_month_state", "platform_cost_config"]) {
        const c = await app.connect();
        try {
          await c.query("BEGIN");
          await c.query(`SELECT set_config('app.current_school_id', $1, true)`, [S1]);
          await expect(c.query(`SELECT 1 FROM "${t}"`)).rejects.toThrow(/permission denied/);
        } finally {
          await c.query("ROLLBACK").catch(() => undefined);
          c.release();
        }
      }
    } finally {
      await app.end();
    }
  });
});
