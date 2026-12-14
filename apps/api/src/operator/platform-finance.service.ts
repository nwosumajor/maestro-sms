// =============================================================================
// PlatformFinanceService — what each school pays beside what it costs to serve
// =============================================================================
// The operator console showed income on three screens (subscriptions, the
// take-rate, message-credit sales) and cost on none, so the owner who sets the
// prices had no way to see whether a school — or a plan — earned more than it
// cost. This is that view: /operator/finance.
//
// THREE PARTS.
//  1. THE RATE CARD (`platform_cost_config`): the operator's own supplier
//     prices. The platform cannot know them; an unset one is ZERO and the page
//     says it is unset, because a guessed cost prints a margin that looks like
//     a fact.
//  2. THE ROLLUP (`rollup`): nightly, on the worker. One month of activity is
//     aggregated into `platform_finance_month`, one row per school per
//     currency. A month that has ENDED is frozen at the rates then in force —
//     a snapshot, like a payslip — so a rate changed next year does not rewrite
//     last year's margin.
//  3. THE READ (`overview`): aggregates over at most twelve months of that
//     small table, paged and searched in SQL.
//
// WHY NOT COMPUTE IT LIVE. The inputs are the payment ledger, the credit
// ledger and every notification delivery on the platform. A live report scans
// them on every open and costs more each year; the rollup scans ONE MONTH per
// run and the page reads schools x 12 rows however old the platform is.
//
// NO EXCHANGE RATE. Costs are in the home currency. Income taken in another
// currency is reported in that currency and netted only against the gateway
// fee charged in it; it is never added to the home-currency margin.
//
// SECURITY: every table here is DENY-ALL to the app role (rls/133) and every
// method runs through the privileged client on the worker. The figures are the
// company's, not a tenant's: no school may read what it costs to serve.
// =============================================================================

import { BadRequestException, Inject, Injectable, Logger, ServiceUnavailableException } from "@nestjs/common";
import { Prisma } from "@sms/db";
import {
  DEFAULT_PLATFORM_COSTS,
  FINANCE_PAGE_SIZE,
  FINANCE_SORTS,
  FINANCE_WINDOWS,
  PLATFORM_HOME_CURRENCY,
  financeLine,
  isCurrency,
  type FinanceLine,
  type FinanceMonthDto,
  type FinanceOtherCurrencyDto,
  type FinanceRollupResult,
  type FinanceSchoolRowDto,
  type FinanceSort,
  type FinanceWindow,
  type GatewayFeeRate,
  type PlatformCostRates,
  type PlatformCostRatesDto,
  type PlatformFinanceDto,
} from "@sms/types";
import { likeLiteral } from "../common/like-literal";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
import { storageBytesBySchool } from "../documents/storage-usage.service";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantDatabase,
} from "../integrity/integrity.foundation";
import { addMonths, buildMonthRows, monthFraction, monthStart, type FinanceRow, type MonthFacts } from "./finance-math";
import { ALL_CUSTOMER_SCHOOLS } from "./operator-fleet";
import { studentsOnRollBySchool } from "./operator-people";

export const FINANCE_ROLLUP_QUEUE = "platform-finance-rollup";
export const FINANCE_ROLLUP_JOB = "platform-finance-rollup-sweep";
export const FINANCE_ROLLUP_SCHEDULER_ID = "platform-finance-rollup-daily";
/** 05:10 — after reconciliation (04:10) and the ledger check (04:40), so a
 *  payment recovered overnight is in the month it is counted against. */
export const DEFAULT_FINANCE_ROLLUP_CRON = "10 5 * * *";

const HOME = PLATFORM_HOME_CURRENCY;
const CONFIG_ID = "costs";
/** The furthest back the rollup ever computes, and the widest window the page
 *  offers. A bound, not a default: nothing here reads further than this. */
export const FINANCE_MAX_MONTHS = 12;
const INSERT_CHUNK = 1000;

// Sanity ceilings on the rate card, in home-currency minor units. Generous —
// they exist to catch a figure typed in major units into a minor-unit field's
// neighbour, not to police a price.
const MAX_PER_1000_MINOR = 100_000_000;
const MAX_STORAGE_GB_MINOR = 100_000_000;
const MAX_INFRA_MONTHLY_MINOR = 1_000_000_000_000;
const MAX_GATEWAY_BP = 1_000;
const MAX_GATEWAY_FLAT_MINOR = 100_000_000;
const MAX_GATEWAY_ROWS = 30;

type Client = NonNullable<PrivilegedDatabaseService["client"]>;

/** The money columns, summed, as float8 — int8 comes back as a bigint, which
 *  JSON cannot carry, and a double holds every integer the platform will see. */
const SUMS = Prisma.sql`
  COALESCE(SUM(f."subscriptionMinor"), 0)::float8  AS "subscriptionMinor",
  COALESCE(SUM(f."takeRateMinor"), 0)::float8      AS "takeRateMinor",
  COALESCE(SUM(f."creditSalesMinor"), 0)::float8   AS "creditSalesMinor",
  COALESCE(SUM(f."gatewayFeeMinor"), 0)::float8    AS "gatewayFeeMinor",
  COALESCE(SUM(f."commissionMinor"), 0)::float8    AS "commissionMinor",
  COALESCE(SUM(f."messagingCostMinor"), 0)::float8 AS "messagingCostMinor",
  COALESCE(SUM(f."storageCostMinor"), 0)::float8   AS "storageCostMinor",
  COALESCE(SUM(f."infraCostMinor"), 0)::float8     AS "infraCostMinor"`;

/** Income and cost over the summed columns — `financeLine` written for
 *  Postgres, needed there because the list is ORDERED and PAGED by margin.
 *  `platform-finance.e2e-spec` drives real rows through both and fails if they
 *  disagree, so this cannot quietly become a second definition. */
const INCOME_SQL = Prisma.sql`(per."subscriptionMinor" + per."takeRateMinor" + per."creditSalesMinor")`;
const COST_SQL = Prisma.sql`(per."gatewayFeeMinor" + per."commissionMinor" + per."messagingCostMinor" + per."storageCostMinor" + per."infraCostMinor")`;

interface SumRow {
  subscriptionMinor: number;
  takeRateMinor: number;
  creditSalesMinor: number;
  gatewayFeeMinor: number;
  commissionMinor: number;
  messagingCostMinor: number;
  storageCostMinor: number;
  infraCostMinor: number;
}

const lineOf = (r: SumRow): FinanceLine =>
  financeLine({
    subscriptionMinor: Math.round(Number(r.subscriptionMinor)),
    takeRateMinor: Math.round(Number(r.takeRateMinor)),
    creditSalesMinor: Math.round(Number(r.creditSalesMinor)),
    gatewayFeeMinor: Math.round(Number(r.gatewayFeeMinor)),
    commissionMinor: Math.round(Number(r.commissionMinor)),
    messagingCostMinor: Math.round(Number(r.messagingCostMinor)),
    storageCostMinor: Math.round(Number(r.storageCostMinor)),
    infraCostMinor: Math.round(Number(r.infraCostMinor)),
  });

const perUnit = (totalMinor: number, units: number): number | null => (units > 0 ? Math.round(totalMinor / units) : null);

export function narrowFinanceWindow(v: unknown): FinanceWindow {
  const n = Number(v);
  return (FINANCE_WINDOWS as readonly number[]).includes(n) ? (n as FinanceWindow) : 12;
}
export function narrowFinanceSort(v: unknown): FinanceSort {
  return (FINANCE_SORTS as readonly string[]).includes(String(v)) ? (v as FinanceSort) : "margin_asc";
}

/** Read a stored `gatewayFees` JSON defensively: it is operator data, but a
 *  malformed entry must drop out rather than poison every month's arithmetic. */
function readGatewayFees(json: unknown): GatewayFeeRate[] {
  if (!Array.isArray(json)) return [];
  const out: GatewayFeeRate[] = [];
  for (const v of json as unknown[]) {
    if (!v || typeof v !== "object") continue;
    const g = v as Record<string, unknown>;
    if (typeof g.currency !== "string" || !Number.isInteger(g.percentBp) || !Number.isInteger(g.flatMinor)) continue;
    out.push({
      currency: g.currency.toUpperCase(),
      percentBp: g.percentBp as number,
      flatMinor: g.flatMinor as number,
      capMinor: Number.isInteger(g.capMinor) ? (g.capMinor as number) : null,
    });
  }
  return out;
}

@Injectable()
export class PlatformFinanceService {
  private readonly logger = new Logger("PlatformFinance");

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly privileged: PrivilegedDatabaseService,
  ) {}

  /** Overridable in tests; everything time-dependent reads the clock here. */
  protected now(): Date {
    return new Date();
  }

  private client(): Client {
    const c = this.privileged.client;
    if (!c) throw new ServiceUnavailableException("Platform finance requires the privileged database configuration");
    return c;
  }

  // ---------------------------------------------------------------------------
  // The rate card
  // ---------------------------------------------------------------------------

  private async readRates(client: Client): Promise<PlatformCostRatesDto> {
    const row = await client.platformCostConfig.findUnique({ where: { id: CONFIG_ID } });
    if (!row) return { ...DEFAULT_PLATFORM_COSTS, currency: HOME, updatedAt: null };
    return {
      currency: HOME,
      smsPer1000Minor: row.smsPer1000Minor,
      whatsappPer1000Minor: row.whatsappPer1000Minor,
      emailPer1000Minor: row.emailPer1000Minor,
      storagePerGbMonthMinor: row.storagePerGbMonthMinor,
      infraMonthlyMinor: Number(row.infraMonthlyMinor),
      gatewayFees: readGatewayFees(row.gatewayFees),
      updatedAt: row.updatedAt,
    };
  }

  /** Set the rate card. Privileged write; audited. Applies to the running
   *  month and every later one — a month already closed keeps the rates it
   *  closed with (unless it closed before ANY card existed). */
  @RunsPrivileged()
  async setRates(p: Principal, input: PlatformCostRates): Promise<PlatformCostRatesDto> {
    const client = this.client();
    const int = (name: string, v: number, max: number) => {
      if (!Number.isInteger(v) || v < 0 || v > max) {
        throw new BadRequestException(`${name} must be a whole number from 0 to ${max} (minor units of ${HOME})`);
      }
    };
    int("smsPer1000Minor", input.smsPer1000Minor, MAX_PER_1000_MINOR);
    int("whatsappPer1000Minor", input.whatsappPer1000Minor, MAX_PER_1000_MINOR);
    int("emailPer1000Minor", input.emailPer1000Minor, MAX_PER_1000_MINOR);
    int("storagePerGbMonthMinor", input.storagePerGbMonthMinor, MAX_STORAGE_GB_MINOR);
    int("infraMonthlyMinor", input.infraMonthlyMinor, MAX_INFRA_MONTHLY_MINOR);
    if (!Array.isArray(input.gatewayFees) || input.gatewayFees.length > MAX_GATEWAY_ROWS) {
      throw new BadRequestException(`gatewayFees must be a list of at most ${MAX_GATEWAY_ROWS} currencies`);
    }
    const seen = new Set<string>();
    const gatewayFees: GatewayFeeRate[] = input.gatewayFees.map((g) => {
      const currency = String(g.currency ?? "").toUpperCase();
      if (!isCurrency(currency)) throw new BadRequestException(`"${g.currency}" is not a currency the platform charges in`);
      if (seen.has(currency)) throw new BadRequestException(`${currency} appears twice in gatewayFees — one rate per currency`);
      seen.add(currency);
      if (!Number.isInteger(g.percentBp) || g.percentBp < 0 || g.percentBp > MAX_GATEWAY_BP) {
        throw new BadRequestException(`${currency}: percentBp must be a whole number 0–${MAX_GATEWAY_BP} (basis points; 150 = 1.5%)`);
      }
      if (!Number.isInteger(g.flatMinor) || g.flatMinor < 0 || g.flatMinor > MAX_GATEWAY_FLAT_MINOR) {
        throw new BadRequestException(`${currency}: flatMinor must be a whole number 0–${MAX_GATEWAY_FLAT_MINOR} (minor units of ${currency})`);
      }
      if (g.capMinor != null && (!Number.isInteger(g.capMinor) || g.capMinor < 0)) {
        throw new BadRequestException(`${currency}: capMinor must be empty or a whole number of minor units`);
      }
      return { currency, percentBp: g.percentBp, flatMinor: g.flatMinor, capMinor: g.capMinor ?? null };
    });

    const data = {
      smsPer1000Minor: input.smsPer1000Minor,
      whatsappPer1000Minor: input.whatsappPer1000Minor,
      emailPer1000Minor: input.emailPer1000Minor,
      storagePerGbMonthMinor: input.storagePerGbMonthMinor,
      infraMonthlyMinor: BigInt(input.infraMonthlyMinor),
      gatewayFees: gatewayFees as unknown as Prisma.InputJsonValue,
    };
    await client.platformCostConfig.upsert({ where: { id: CONFIG_ID }, update: data, create: { id: CONFIG_ID, ...data } });

    await this.db.runAsTenant({ schoolId: p.schoolId, userId: p.userId }, (tx) =>
      this.audit.record(
        {
          actorId: p.userId,
          action: "operator.platform_costs.update",
          entity: "platform_cost_config",
          entityId: CONFIG_ID,
          schoolId: p.schoolId,
          metadata: { ...input, gatewayFees, currency: HOME },
        },
        tx,
      ),
    );
    return this.readRates(client);
  }

  // ---------------------------------------------------------------------------
  // The rollup
  // ---------------------------------------------------------------------------

  /**
   * Compute every month of the last twelve that is not frozen.
   *
   * A month is left alone once it is CLOSED with a rate card applied. Three
   * cases are recomputed:
   *  - the running month (always: it is to date);
   *  - a month that has ended but was never closed (the run that would have
   *    closed it did not happen — this one does, so a missed night heals);
   *  - a month closed while NO rate card existed, once one does. Without this
   *    the first run would freeze a year of history at a cost of zero, on the
   *    day the page is first opened and before anybody could have set a rate.
   *
   * A first run therefore backfills twelve months. Those months use TODAY's
   * pupil counts and stored bytes (neither has a history) — the page says so.
   *
   * Each month is its own transaction and its own try: one month failing is
   * counted in `failed` and does not stop the others.
   */
  @RunsPrivileged({ timeoutMs: 600_000 })
  async rollup(trigger: "SCHEDULED" | "MANUAL"): Promise<FinanceRollupResult> {
    const client = this.client();
    const now = this.now();
    const current = monthStart(now);
    const first = addMonths(current, -(FINANCE_MAX_MONTHS - 1));
    const rates = await this.readRates(client);
    const states = new Map(
      (await client.platformFinanceMonthState.findMany({ where: { month: { gte: first } } })).map((s) => [s.month.getTime(), s]),
    );

    const due: Date[] = [];
    let skipped = 0;
    for (let m = first; m.getTime() <= current.getTime(); m = addMonths(m, 1)) {
      const s = states.get(m.getTime());
      const frozen = !!s?.closedAt && (s.ratesAt != null || rates.updatedAt == null);
      if (frozen) skipped += 1;
      else due.push(m);
    }

    const result: FinanceRollupResult = { months: 0, skipped, rows: 0, failed: 0 };
    if (due.length === 0) return result;

    // Neither has a history, so both are read ONCE and shared by every month
    // this run computes — the headcount alone is seconds at fleet scale.
    const [schools, onRoll, bytes] = await Promise.all([
      client.$queryRaw<Array<{ id: string; createdAt: Date }>>(
        Prisma.sql`SELECT id, "createdAt" FROM school WHERE "isPlatform" = false`,
      ),
      studentsOnRollBySchool(client, ALL_CUSTOMER_SCHOOLS),
      storageBytesBySchool(client),
    ]);

    for (const month of due) {
      try {
        const end = addMonths(month, 1);
        // A school is in a month only if it existed before the month ended —
        // otherwise a backfill shares last year's hosting bill with a school
        // that joined last week.
        const pupils = new Map<string, number>();
        for (const s of schools) if (s.createdAt.getTime() < end.getTime()) pupils.set(s.id, onRoll.get(s.id) ?? 0);
        const facts = await this.factsFor(client, month, end, pupils, bytes);
        const fraction = monthFraction(month, now);
        const rows = buildMonthRows(facts, rates, HOME, fraction);
        await this.writeMonth(client, month, rows, { now, closed: fraction >= 1, ratesAt: rates.updatedAt, schools: pupils.size });
        result.months += 1;
        result.rows += rows.length;
      } catch (err) {
        result.failed += 1;
        this.logger.error(
          `Finance rollup (${trigger}) could not compute ${month.toISOString().slice(0, 7)}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return result;
  }

  /** One month of activity. Every query is bounded to [month, end) and states
   *  its status predicate as a literal, so each walks an index over that month
   *  rather than the table's lifetime. */
  private async factsFor(
    client: Client,
    month: Date,
    end: Date,
    pupils: Map<string, number>,
    storageBytes: Map<string, number>,
  ): Promise<MonthFacts> {
    const [subs, credits, takeRate, commissions, messages] = await Promise.all([
      // Keyed on createdAt, like the revenue figures on /operator — the two
      // pages must give the same answer for the same month.
      client.$queryRaw<Array<{ schoolId: string; currency: string; amountMinor: number }>>(Prisma.sql`
        SELECT "schoolId", currency, "amountMinor"::float8 AS "amountMinor"
          FROM platform_subscription_payment
         WHERE status = 'PAID' AND "createdAt" >= ${month} AND "createdAt" < ${end}`),
      client.$queryRaw<Array<{ schoolId: string; currency: string; amountMinor: number }>>(Prisma.sql`
        SELECT "schoolId", currency, "amountMinor"
          FROM message_credit_entry
         WHERE reason = 'PURCHASE' AND "createdAt" >= ${month} AND "createdAt" < ${end}
           AND "amountMinor" IS NOT NULL AND currency IS NOT NULL`),
      // Per currency, through the invoice: a payment carries no currency of its own.
      client.$queryRaw<Array<{ schoolId: string; currency: string; feeMinor: number; payments: number }>>(Prisma.sql`
        SELECT p."schoolId", i.currency,
               COALESCE(SUM(p."platformFeeMinor"), 0)::float8 AS "feeMinor",
               count(*)::int                                  AS payments
          FROM "payment" p JOIN "invoice" i ON i.id = p."invoiceId"
         WHERE p.status = 'POSTED' AND p."platformFeeMinor" > 0
           AND p."createdAt" >= ${month} AND p."createdAt" < ${end}
         GROUP BY p."schoolId", i.currency`),
      client.$queryRaw<Array<{ schoolId: string; currency: string; amountMinor: number }>>(Prisma.sql`
        SELECT "schoolId", currency, "amountMinor"
          FROM agent_commission
         WHERE "createdAt" >= ${month} AND "createdAt" < ${end}`),
      // DELIVERED, not queued: a message the gateway never accepted cost nothing.
      client.$queryRaw<Array<{ schoolId: string; channel: string; count: number }>>(Prisma.sql`
        SELECT "schoolId", channel::text AS channel, count(*)::int AS count
          FROM notification_delivery
         WHERE status = 'SENT' AND "createdAt" >= ${month} AND "createdAt" < ${end}
           AND channel IN ('SMS', 'WHATSAPP', 'EMAIL')
         GROUP BY "schoolId", channel`),
    ]);
    return {
      pupils,
      subscriptionPayments: subs.map((r) => ({ ...r, amountMinor: Math.round(Number(r.amountMinor)) })),
      creditPurchases: credits.map((r) => ({ ...r, amountMinor: Number(r.amountMinor) })),
      takeRate: takeRate.map((r) => ({ ...r, feeMinor: Math.round(Number(r.feeMinor)), payments: Number(r.payments) })),
      commissions: commissions.map((r) => ({ ...r, amountMinor: Number(r.amountMinor) })),
      messages: messages.map((r) => ({ ...r, count: Number(r.count) })),
      storageBytes,
    };
  }

  /** Replace one month's rows and stamp its state, atomically: a reader never
   *  sees a month half-written, and a failure leaves the previous figures. */
  private async writeMonth(
    client: Client,
    month: Date,
    rows: FinanceRow[],
    meta: { now: Date; closed: boolean; ratesAt: Date | null; schools: number },
  ): Promise<void> {
    await client.$transaction(
      async (tx) => {
        // A SCHOOL CAN BE PURGED WHILE THE ROLLUP RUNS. Its row then fails the
        // foreign key and took the WHOLE month with it ("could not compute
        // 2026-12") — found in CI, where suites delete their schools beside
        // this one, and possible in production during a purge. KEY SHARE locks
        // the schools being written (a delete waits for this commit, as the FK
        // check itself would make it), and a school already gone is simply not
        // written: it has no month to report.
        const ids = [...new Set(rows.map((r) => r.schoolId))];
        const present = ids.length
          ? new Set(
              (await tx.$queryRaw<Array<{ id: string }>>(
                Prisma.sql`SELECT id FROM school WHERE id = ANY(${ids}::uuid[]) FOR KEY SHARE`,
              )).map((r) => r.id),
            )
          : new Set<string>();
        const live = rows.filter((r) => present.has(r.schoolId));
        if (live.length < rows.length) {
          this.logger.warn(`Finance rollup ${month.toISOString().slice(0, 7)}: ${rows.length - live.length} row(s) skipped for school(s) removed during the run`);
        }
        await tx.platformFinanceMonth.deleteMany({ where: { month } });
        for (let i = 0; i < live.length; i += INSERT_CHUNK) {
          await tx.platformFinanceMonth.createMany({
            data: live.slice(i, i + INSERT_CHUNK).map((r) => ({
              schoolId: r.schoolId,
              month,
              currency: r.currency,
              pupils: r.pupils,
              subscriptionMinor: BigInt(r.subscriptionMinor),
              subscriptionPayments: r.subscriptionPayments,
              takeRateMinor: BigInt(r.takeRateMinor),
              takeRatePayments: r.takeRatePayments,
              creditSalesMinor: BigInt(r.creditSalesMinor),
              creditPurchases: r.creditPurchases,
              gatewayFeeMinor: BigInt(r.gatewayFeeMinor),
              commissionMinor: BigInt(r.commissionMinor),
              smsCount: r.smsCount,
              whatsappCount: r.whatsappCount,
              emailCount: r.emailCount,
              messagingCostMinor: BigInt(r.messagingCostMinor),
              storageBytes: BigInt(Math.round(r.storageBytes)),
              storageCostMinor: BigInt(r.storageCostMinor),
              infraCostMinor: BigInt(r.infraCostMinor),
            })),
          });
        }
        const state = { computedAt: meta.now, closedAt: meta.closed ? meta.now : null, ratesAt: meta.ratesAt, schools: meta.schools };
        await tx.platformFinanceMonthState.upsert({ where: { month }, update: state, create: { month, ...state } });
      },
      // Far above a real month (thousands of small rows); the default 5 s is
      // sized for a request, not a batch.
      { timeout: 120_000 },
    );
  }

  /** Run the rollup now (the page's button). Audited to the person. */
  @RunsPrivileged({ timeoutMs: 600_000 })
  async runManual(p: Principal): Promise<FinanceRollupResult> {
    const result = await this.rollup("MANUAL");
    await this.db.runAsTenant({ schoolId: p.schoolId, userId: p.userId }, (tx) =>
      this.audit.record(
        { actorId: p.userId, action: "operator.finance.rollup.run", entity: "platform_finance_month", entityId: "fleet", schoolId: p.schoolId, metadata: { ...result } },
        tx,
      ),
    );
    return result;
  }

  // ---------------------------------------------------------------------------
  // The read
  // ---------------------------------------------------------------------------

  /**
   * The finance page. Reads ONLY the rollup — at most `window` months of it —
   * so its cost follows the number of schools, never the platform's age.
   *
   * Audited: it is every school's commercial position on one screen.
   */
  @RunsPrivileged()
  async overview(
    p: Principal,
    opts: { window?: FinanceWindow; q?: string; page?: number; sort?: FinanceSort } = {},
  ): Promise<PlatformFinanceDto> {
    const client = this.client();
    const window = narrowFinanceWindow(opts.window);
    const sort = narrowFinanceSort(opts.sort);
    const page = Math.max(1, Math.floor(opts.page ?? 1) || 1);
    const q = (opts.q ?? "").trim().slice(0, 100);
    const from = addMonths(monthStart(this.now()), -(window - 1));

    const per = Prisma.sql`
      SELECT f."schoolId", ${SUMS},
             (array_agg(f.pupils ORDER BY f.month DESC))[1]::int               AS pupils,
             COALESCE(SUM(f."smsCount" + f."whatsappCount" + f."emailCount"), 0)::int AS messages
        FROM platform_finance_month f
       WHERE f.month >= ${from} AND f.currency = ${HOME}
       GROUP BY f."schoolId"`;
    // `%` and `_` are characters in a school's name, not wildcards.
    const like = `%${likeLiteral(q)}%`;
    const order = {
      margin_asc: Prisma.sql`(${INCOME_SQL} - ${COST_SQL}) ASC`,
      margin_desc: Prisma.sql`(${INCOME_SQL} - ${COST_SQL}) DESC`,
      cost_desc: Prisma.sql`${COST_SQL} DESC`,
      income_desc: Prisma.sql`${INCOME_SQL} DESC`,
      name: Prisma.sql`s.name ASC`,
    }[sort];

    const [rates, states, months, others, schoolRows, fleet, retention] = await Promise.all([
      this.readRates(client),
      client.platformFinanceMonthState.findMany({ where: { month: { gte: from } }, orderBy: { month: "asc" } }),
      client.$queryRaw<
        Array<SumRow & { month: Date; schools: number; pupils: number; sms: number; whatsapp: number; email: number; subs: number; takes: number; credits: number; bytes: number }>
      >(Prisma.sql`
        SELECT f.month, count(*)::int AS schools, COALESCE(SUM(f.pupils), 0)::int AS pupils, ${SUMS},
               COALESCE(SUM(f."smsCount"), 0)::int             AS sms,
               COALESCE(SUM(f."whatsappCount"), 0)::int        AS whatsapp,
               COALESCE(SUM(f."emailCount"), 0)::int           AS email,
               COALESCE(SUM(f."subscriptionPayments"), 0)::int AS subs,
               COALESCE(SUM(f."takeRatePayments"), 0)::int     AS takes,
               COALESCE(SUM(f."creditPurchases"), 0)::int      AS credits,
               COALESCE(SUM(f."storageBytes"), 0)::float8      AS bytes
          FROM platform_finance_month f
         WHERE f.month >= ${from} AND f.currency = ${HOME}
         GROUP BY f.month ORDER BY f.month`),
      client.$queryRaw<Array<SumRow & { currency: string; schools: number }>>(Prisma.sql`
        SELECT f.currency, count(DISTINCT f."schoolId")::int AS schools, ${SUMS}
          FROM platform_finance_month f
         WHERE f.month >= ${from} AND f.currency <> ${HOME}
         GROUP BY f.currency ORDER BY f.currency`),
      // Ordered and paged in SQL, on a TOTAL order (the id breaks ties), with
      // the count of the SAME filtered set beside it.
      client.$queryRaw<Array<SumRow & { schoolId: string; name: string; pupils: number; messages: number; total: number }>>(Prisma.sql`
        WITH per AS (${per})
        SELECT per.*, s.name, count(*) OVER()::int AS total
          FROM per JOIN school s ON s.id = per."schoolId"
         WHERE ${q ? Prisma.sql`s.name ILIKE ${like}` : Prisma.sql`true`}
         ORDER BY ${order}, per."schoolId" ASC
         LIMIT ${FINANCE_PAGE_SIZE} OFFSET ${(page - 1) * FINANCE_PAGE_SIZE}`),
      // Over EVERY school in the window — never narrowed by the search below it.
      client.$queryRaw<Array<{ schools: number; loss: number }>>(Prisma.sql`
        WITH per AS (${per})
        SELECT count(*)::int AS schools,
               count(*) FILTER (WHERE ${INCOME_SQL} - ${COST_SQL} < 0)::int AS loss
          FROM per`),
      client.$queryRaw<Array<{ paid: number; lapsed: number }>>(Prisma.sql`
        SELECT count(*)::int AS paid,
               count(*) FILTER (
                 WHERE ss."schoolId" IS NULL OR ss.status <> 'ACTIVE'
                    OR ss."currentPeriodEnd" IS NULL OR ss."currentPeriodEnd" < now()
               )::int AS lapsed
          FROM (SELECT DISTINCT "schoolId" FROM platform_finance_month
                 WHERE month >= ${from} AND "subscriptionPayments" > 0) paid
          LEFT JOIN school_subscription ss ON ss."schoolId" = paid."schoolId"`),
    ]);

    const closedAt = new Map(states.map((s) => [s.month.getTime(), s.closedAt]));
    const trend: FinanceMonthDto[] = months.map((m) => ({
      month: m.month,
      closed: closedAt.get(m.month.getTime()) != null,
      schools: Number(m.schools),
      pupils: Number(m.pupils),
      ...lineOf(m),
    }));
    const sum = <K extends keyof SumRow>(k: K) => months.reduce((n, m) => n + Number(m[k]), 0);
    const totalsLine = lineOf({
      subscriptionMinor: sum("subscriptionMinor"),
      takeRateMinor: sum("takeRateMinor"),
      creditSalesMinor: sum("creditSalesMinor"),
      gatewayFeeMinor: sum("gatewayFeeMinor"),
      commissionMinor: sum("commissionMinor"),
      messagingCostMinor: sum("messagingCostMinor"),
      storageCostMinor: sum("storageCostMinor"),
      infraCostMinor: sum("infraCostMinor"),
    });
    const count = (k: "sms" | "whatsapp" | "email" | "subs" | "takes" | "credits") => months.reduce((n, m) => n + Number(m[k]), 0);
    const latest = months[months.length - 1];
    const smsCount = count("sms");
    const whatsappCount = count("whatsapp");
    const emailCount = count("email");
    const messages = smsCount + whatsappCount + emailCount;
    // Pupil-MONTHS and school-MONTHS: a school on roll for three of the window's
    // months is three school-months, so the per-month figures are true averages.
    const pupilMonths = months.reduce((n, m) => n + Number(m.pupils), 0);
    const schoolMonths = months.reduce((n, m) => n + Number(m.schools), 0);
    const charges = count("subs") + count("credits");

    const otherCurrencies: FinanceOtherCurrencyDto[] = others.map((o) => {
      const l = lineOf(o);
      return {
        currency: o.currency,
        subscriptionMinor: l.subscriptionMinor,
        takeRateMinor: l.takeRateMinor,
        creditSalesMinor: l.creditSalesMinor,
        incomeMinor: l.incomeMinor,
        gatewayFeeMinor: l.gatewayFeeMinor,
        commissionMinor: l.commissionMinor,
        schools: Number(o.schools),
      };
    });
    const rows: FinanceSchoolRowDto[] = schoolRows.map((r) => ({
      schoolId: r.schoolId,
      name: r.name,
      pupils: Number(r.pupils ?? 0),
      messages: Number(r.messages),
      ...lineOf(r),
    }));

    await this.db.runAsTenant({ schoolId: p.schoolId, userId: p.userId }, (tx) =>
      this.audit.record(
        { actorId: p.userId, action: "operator.finance.view", entity: "platform_finance_month", entityId: "fleet", schoolId: p.schoolId, metadata: { window, page, sort, searched: q.length > 0 } },
        tx,
      ),
    );

    return {
      homeCurrency: HOME,
      window,
      from,
      rates,
      computedAt: states.reduce<Date | null>((d, s) => (!d || s.computedAt > d ? s.computedAt : d), null),
      monthsComputed: states.length,
      totals: {
        ...totalsLine,
        schools: Number(fleet[0]?.schools ?? 0),
        smsCount,
        whatsappCount,
        emailCount,
        subscriptionPayments: count("subs"),
        takeRatePayments: count("takes"),
        creditPurchases: count("credits"),
        storageBytes: Number(latest?.bytes ?? 0),
        pupils: Number(latest?.pupils ?? 0),
      },
      unit: {
        costPerPupilMonthMinor: perUnit(totalsLine.costMinor, pupilMonths),
        incomePerPupilMonthMinor: perUnit(totalsLine.incomeMinor, pupilMonths),
        costPerSchoolMonthMinor: perUnit(totalsLine.costMinor, schoolMonths),
        costPer1000MessagesMinor: messages > 0 ? Math.round((totalsLine.messagingCostMinor * 1000) / messages) : null,
        gatewayFeePerChargeMinor: perUnit(totalsLine.gatewayFeeMinor, charges),
      },
      trend,
      otherCurrencies,
      lossMaking: Number(fleet[0]?.loss ?? 0),
      retention: { paidInWindow: Number(retention[0]?.paid ?? 0), lapsedNow: Number(retention[0]?.lapsed ?? 0) },
      schools: { rows, total: Number(schoolRows[0]?.total ?? 0), page, pageSize: FINANCE_PAGE_SIZE, sort, q },
    };
  }
}
