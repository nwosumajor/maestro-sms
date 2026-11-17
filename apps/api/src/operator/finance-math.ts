// =============================================================================
// Platform finance — the arithmetic, and nothing else
// =============================================================================
// Pure functions: no database, no clock. The rollup service gathers a month's
// facts and hands them here, so every figure the finance page prints can be
// checked by hand in a unit test.
//
// Three rules hold throughout:
//  - integer minor units in, integer minor units out;
//  - nothing is converted between currencies — a row is in ONE currency;
//  - a shared bill is split so the parts add up to the bill EXACTLY
//    (`allocateByWeight`), because a per-school table whose column does not
//    total the figure above it is a table nobody trusts.
// =============================================================================

import type { GatewayFeeRate, PlatformCostRates } from "@sms/types";

const GB = 1024 ** 3;

/** What the gateway keeps of one charge. A currency with no stated rate costs
 *  nothing HERE — the page says the rate is missing rather than guessing one. */
export function gatewayFeeMinor(amountMinor: number, rate: GatewayFeeRate | undefined): number {
  if (!rate || amountMinor <= 0) return 0;
  const fee = Math.round((amountMinor * rate.percentBp) / 10_000) + rate.flatMinor;
  const capped = rate.capMinor == null ? fee : Math.min(fee, rate.capMinor);
  // A gateway cannot keep more than it charged.
  return Math.max(0, Math.min(capped, amountMinor));
}

/** Cost of `count` messages at a per-THOUSAND price. */
export function per1000CostMinor(count: number, per1000Minor: number): number {
  return Math.round((count * per1000Minor) / 1000);
}

export function messagingCostMinor(
  counts: { sms: number; whatsapp: number; email: number },
  rates: Pick<PlatformCostRates, "smsPer1000Minor" | "whatsappPer1000Minor" | "emailPer1000Minor">,
): number {
  return (
    per1000CostMinor(counts.sms, rates.smsPer1000Minor) +
    per1000CostMinor(counts.whatsapp, rates.whatsappPer1000Minor) +
    per1000CostMinor(counts.email, rates.emailPer1000Minor)
  );
}

/** Holding `bytes` for `fraction` of a month. */
export function storageCostMinor(bytes: number, perGbMonthMinor: number, fraction: number): number {
  return Math.round((bytes / GB) * perGbMonthMinor * fraction);
}

/**
 * Split `totalMinor` across keys in proportion to their weights, so the parts
 * sum to the total EXACTLY (largest remainder). Rounding each share on its own
 * loses or invents a few minor units per school, and at 5,000 schools the
 * column stops adding up to the bill.
 *
 * No weight at all (no school has a pupil on roll) splits it EQUALLY: the bill
 * is still owed, and dropping it would report a hosting cost of zero.
 */
export function allocateByWeight(totalMinor: number, weights: ReadonlyMap<string, number>): Map<string, number> {
  const out = new Map<string, number>();
  const keys = [...weights.keys()].sort();
  if (keys.length === 0 || totalMinor <= 0) {
    for (const k of keys) out.set(k, 0);
    return out;
  }
  const sum = keys.reduce((n, k) => n + Math.max(0, weights.get(k) ?? 0), 0);
  const weightOf = (k: string) => (sum > 0 ? Math.max(0, weights.get(k) ?? 0) : 1);
  const denom = sum > 0 ? sum : keys.length;
  let given = 0;
  const rema: Array<{ k: string; r: number }> = [];
  for (const k of keys) {
    const exact = (totalMinor * weightOf(k)) / denom;
    const floor = Math.floor(exact);
    out.set(k, floor);
    given += floor;
    rema.push({ k, r: exact - floor });
  }
  // Hand the leftover units to the largest remainders; ties by key, so the
  // split is the same every run.
  rema.sort((a, b) => b.r - a.r || a.k.localeCompare(b.k));
  for (let i = 0; i < totalMinor - given; i++) {
    const k = rema[i % rema.length].k;
    out.set(k, (out.get(k) ?? 0) + 1);
  }
  return out;
}

/** First instant of the UTC month containing `d`. */
export function monthStart(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

/** First instant of the month `n` months after `month` (n may be negative). */
export function addMonths(month: Date, n: number): Date {
  return new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + n, 1));
}

/** How much of `month` has elapsed at `now`: 1 once it has ended, never 0 for
 *  a month that has started (a run in its first second still bills that second). */
export function monthFraction(month: Date, now: Date): number {
  const start = month.getTime();
  const end = addMonths(month, 1).getTime();
  if (now.getTime() >= end) return 1;
  if (now.getTime() <= start) return 0;
  return (now.getTime() - start) / (end - start);
}

// -----------------------------------------------------------------------------
// One month's facts -> one month's rows
// -----------------------------------------------------------------------------

export interface MonthFacts {
  /** Every customer school, with pupils on roll (0 if none). */
  pupils: ReadonlyMap<string, number>;
  /** Each PAID subscription charge. */
  subscriptionPayments: ReadonlyArray<{ schoolId: string; currency: string; amountMinor: number }>;
  /** Each message-credit bundle bought. */
  creditPurchases: ReadonlyArray<{ schoolId: string; currency: string; amountMinor: number }>;
  /** Take-rate earned, already summed per school and currency. */
  takeRate: ReadonlyArray<{ schoolId: string; currency: string; feeMinor: number; payments: number }>;
  commissions: ReadonlyArray<{ schoolId: string; currency: string; amountMinor: number }>;
  messages: ReadonlyArray<{ schoolId: string; channel: string; count: number }>;
  storageBytes: ReadonlyMap<string, number>;
}

export interface FinanceRow {
  schoolId: string;
  currency: string;
  pupils: number;
  subscriptionMinor: number;
  subscriptionPayments: number;
  takeRateMinor: number;
  takeRatePayments: number;
  creditSalesMinor: number;
  creditPurchases: number;
  gatewayFeeMinor: number;
  commissionMinor: number;
  smsCount: number;
  whatsappCount: number;
  emailCount: number;
  messagingCostMinor: number;
  storageBytes: number;
  storageCostMinor: number;
  infraCostMinor: number;
}

const emptyRow = (schoolId: string, currency: string): FinanceRow => ({
  schoolId,
  currency,
  pupils: 0,
  subscriptionMinor: 0,
  subscriptionPayments: 0,
  takeRateMinor: 0,
  takeRatePayments: 0,
  creditSalesMinor: 0,
  creditPurchases: 0,
  gatewayFeeMinor: 0,
  commissionMinor: 0,
  smsCount: 0,
  whatsappCount: 0,
  emailCount: 0,
  messagingCostMinor: 0,
  storageBytes: 0,
  storageCostMinor: 0,
  infraCostMinor: 0,
});

/**
 * Build a month's rows.
 *
 * EVERY customer school gets a home-currency row, income or not: a school that
 * paid nothing this month still occupied the database and still received
 * messages, and leaving it out is how a loss-making school disappears from the
 * list that exists to find it. A row in another currency exists only where
 * money was actually taken in that currency.
 *
 * `fraction` is how much of the month has elapsed (1 for a closed month). It
 * scales the two costs that accrue with TIME — hosting and storage — so a month
 * ten days old is not charged a full month's hosting against ten days' income.
 * Usage costs (messages, gateway fees) need no scaling: they are counted.
 */
export function buildMonthRows(
  facts: MonthFacts,
  rates: PlatformCostRates,
  homeCurrency: string,
  fraction: number,
): FinanceRow[] {
  const rows = new Map<string, FinanceRow>();
  const row = (schoolId: string, currency: string): FinanceRow => {
    const key = `${schoolId}|${currency}`;
    let r = rows.get(key);
    if (!r) rows.set(key, (r = emptyRow(schoolId, currency)));
    return r;
  };
  const feeRate = new Map(rates.gatewayFees.map((g) => [g.currency.toUpperCase(), g]));
  // A fact about a school that is not a customer school (the platform org, a
  // school deleted mid-run) is dropped rather than given a row of its own.
  const known = (schoolId: string) => facts.pupils.has(schoolId);

  for (const [schoolId, pupils] of facts.pupils) row(schoolId, homeCurrency).pupils = pupils;

  for (const p of facts.subscriptionPayments) {
    if (!known(p.schoolId)) continue;
    const r = row(p.schoolId, p.currency);
    r.subscriptionMinor += p.amountMinor;
    r.subscriptionPayments += 1;
    r.gatewayFeeMinor += gatewayFeeMinor(p.amountMinor, feeRate.get(p.currency.toUpperCase()));
  }
  for (const p of facts.creditPurchases) {
    if (!known(p.schoolId)) continue;
    const r = row(p.schoolId, p.currency);
    r.creditSalesMinor += p.amountMinor;
    r.creditPurchases += 1;
    r.gatewayFeeMinor += gatewayFeeMinor(p.amountMinor, feeRate.get(p.currency.toUpperCase()));
  }
  for (const t of facts.takeRate) {
    if (!known(t.schoolId)) continue;
    const r = row(t.schoolId, t.currency);
    // No gateway fee here: a parent's payment is charged to the SCHOOL's
    // subaccount, which bears the gateway's fee. The platform's cut arrives net.
    r.takeRateMinor += t.feeMinor;
    r.takeRatePayments += t.payments;
  }
  for (const c of facts.commissions) {
    if (!known(c.schoolId)) continue;
    row(c.schoolId, c.currency).commissionMinor += c.amountMinor;
  }
  for (const m of facts.messages) {
    if (!known(m.schoolId)) continue;
    const r = row(m.schoolId, homeCurrency);
    if (m.channel === "SMS") r.smsCount += m.count;
    else if (m.channel === "WHATSAPP") r.whatsappCount += m.count;
    else if (m.channel === "EMAIL") r.emailCount += m.count;
  }

  const infra = allocateByWeight(Math.round(rates.infraMonthlyMinor * fraction), facts.pupils);
  for (const schoolId of facts.pupils.keys()) {
    const r = row(schoolId, homeCurrency);
    r.messagingCostMinor = messagingCostMinor({ sms: r.smsCount, whatsapp: r.whatsappCount, email: r.emailCount }, rates);
    r.storageBytes = facts.storageBytes.get(schoolId) ?? 0;
    r.storageCostMinor = storageCostMinor(r.storageBytes, rates.storagePerGbMonthMinor, fraction);
    r.infraCostMinor = infra.get(schoolId) ?? 0;
  }
  return [...rows.values()].sort((a, b) => a.schoolId.localeCompare(b.schoolId) || a.currency.localeCompare(b.currency));
}
