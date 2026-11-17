// =============================================================================
// Platform finance — what a school pays beside what it costs to serve
// =============================================================================
// The operator's revenue-and-cost page (/operator/finance). Every figure is in
// integer minor units of the currency named beside it. THERE IS NO EXCHANGE
// RATE IN THIS PLATFORM: margin is computed only where income and cost are in
// the same currency (the platform's home currency); income taken in any other
// currency is reported in that currency and netted against nothing but the
// gateway fee charged in it.
// =============================================================================

/** What a gateway keeps of ONE charge on the platform's own account, in the
 *  currency it charged: `percentBp` of the amount plus `flatMinor`, never more
 *  than `capMinor` (null = uncapped). */
export interface GatewayFeeRate {
  currency: string;
  percentBp: number;
  flatMinor: number;
  capMinor: number | null;
}

/** The operator's own unit costs. Home currency throughout, except
 *  `gatewayFees` (per charge currency). */
export interface PlatformCostRates {
  smsPer1000Minor: number;
  whatsappPer1000Minor: number;
  emailPer1000Minor: number;
  storagePerGbMonthMinor: number;
  infraMonthlyMinor: number;
  gatewayFees: GatewayFeeRate[];
}

/** ZERO — the fail-safe. A cost nobody stated is reported as not stated, never
 *  guessed: a guessed cost produces a margin that looks like a fact. */
export const DEFAULT_PLATFORM_COSTS: PlatformCostRates = {
  smsPer1000Minor: 0,
  whatsappPer1000Minor: 0,
  emailPer1000Minor: 0,
  storagePerGbMonthMinor: 0,
  infraMonthlyMinor: 0,
  gatewayFees: [],
};

export interface PlatformCostRatesDto extends PlatformCostRates {
  /** The currency every non-gateway figure is in. */
  currency: string;
  /** null = the operator has never saved a rate card, so every cost is zero. */
  updatedAt: Date | null;
}

/** Income, cost and margin in ONE currency. `incomeMinor`, `costMinor` and
 *  `marginMinor` are derived from the parts by `financeLine` — one definition,
 *  so a total can never disagree with the figures printed beside it. */
export interface FinanceLine {
  subscriptionMinor: number;
  takeRateMinor: number;
  creditSalesMinor: number;
  incomeMinor: number;
  gatewayFeeMinor: number;
  commissionMinor: number;
  messagingCostMinor: number;
  storageCostMinor: number;
  infraCostMinor: number;
  costMinor: number;
  marginMinor: number;
}

/** The parts a FinanceLine is built from. */
export type FinanceParts = Omit<FinanceLine, "incomeMinor" | "costMinor" | "marginMinor">;

/** THE definition of income, cost and margin. */
export function financeLine(p: FinanceParts): FinanceLine {
  const incomeMinor = p.subscriptionMinor + p.takeRateMinor + p.creditSalesMinor;
  const costMinor =
    p.gatewayFeeMinor + p.commissionMinor + p.messagingCostMinor + p.storageCostMinor + p.infraCostMinor;
  return { ...p, incomeMinor, costMinor, marginMinor: incomeMinor - costMinor };
}

export interface FinanceSchoolRowDto extends FinanceLine {
  schoolId: string;
  name: string;
  /** Pupils on roll in the most recent month of the window. */
  pupils: number;
  /** External messages delivered (SMS + WhatsApp + email) in the window. */
  messages: number;
}

export interface FinanceMonthDto extends FinanceLine {
  /** First day of the month (a calendar DAY, midnight UTC). */
  month: Date;
  /** false = the month is still running; its figures are to date. */
  closed: boolean;
  schools: number;
  pupils: number;
}

export interface FinanceOtherCurrencyDto {
  currency: string;
  subscriptionMinor: number;
  takeRateMinor: number;
  creditSalesMinor: number;
  incomeMinor: number;
  gatewayFeeMinor: number;
  commissionMinor: number;
  schools: number;
}

export const FINANCE_WINDOWS = [1, 3, 6, 12] as const;
export type FinanceWindow = (typeof FINANCE_WINDOWS)[number];
export const FINANCE_SORTS = ["margin_asc", "margin_desc", "cost_desc", "income_desc", "name"] as const;
export type FinanceSort = (typeof FINANCE_SORTS)[number];
export const FINANCE_PAGE_SIZE = 25;

export interface PlatformFinanceDto {
  homeCurrency: string;
  /** How many calendar months the figures cover, the running one included. */
  window: FinanceWindow;
  /** First day of the first month covered. */
  from: Date;
  rates: PlatformCostRatesDto;
  /** When the rollup last ran. null = it has never run; every figure is empty
   *  because nothing has been computed, NOT because nothing happened. */
  computedAt: Date | null;
  /** Months of the window the rollup has computed. Fewer than `window` means
   *  the totals are short of the period the heading states. */
  monthsComputed: number;
  /** Home-currency totals over the window. */
  totals: FinanceLine & {
    /** Schools with any row in the window. */
    schools: number;
    smsCount: number;
    whatsappCount: number;
    emailCount: number;
    subscriptionPayments: number;
    takeRatePayments: number;
    creditPurchases: number;
    /** Bytes held, most recent month. */
    storageBytes: number;
    /** Pupils on roll, most recent month. */
    pupils: number;
  };
  /** What one unit costs. null where the denominator is zero — "no messages
   *  were sent" is not "a message costs nothing". */
  unit: {
    costPerPupilMonthMinor: number | null;
    incomePerPupilMonthMinor: number | null;
    costPerSchoolMonthMinor: number | null;
    /** Messaging cost per 1,000 delivered messages. */
    costPer1000MessagesMinor: number | null;
    /** Average gateway fee per charge on the platform's account. */
    gatewayFeePerChargeMinor: number | null;
  };
  trend: FinanceMonthDto[];
  /** Income taken in currencies other than the home one. Not in `totals`. */
  otherCurrencies: FinanceOtherCurrencyDto[];
  /** Schools whose home-currency cost exceeded their income over the window —
   *  counted over EVERY school, not the page below. */
  lossMaking: number;
  retention: {
    /** Schools that paid a subscription charge in the window. */
    paidInWindow: number;
    /** Of those, how many are not in a paid period today. */
    lapsedNow: number;
  };
  schools: { rows: FinanceSchoolRowDto[]; total: number; page: number; pageSize: number; sort: FinanceSort; q: string };
}

/** What one rollup run did. `failed` is the jobs-console convention: months
 *  this run tried to compute and could not. */
export interface FinanceRollupResult {
  /** Months (re)computed by this run. */
  months: number;
  /** Months left alone because they are closed and frozen. */
  skipped: number;
  /** School-month rows written. */
  rows: number;
  failed: number;
}
