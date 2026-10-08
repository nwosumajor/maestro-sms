// =============================================================================
// Storage economics — what the operator's storage figures MEAN
// =============================================================================
// Bytes alone rank big schools first, which is no news. The two questions an
// operator acts on are "who stores far more per pupil than is usual" (a school
// filming every lesson in 1080p) and "does what they store cost us more than
// they pay". The first is currency-free; the second is answered ONLY where the
// two figures are in the same currency.
//
// THERE IS NO FX RATE IN THIS PLATFORM. The storage estimate is USD (the cloud
// bill's currency) and most schools are billed in their own. Converting would
// mean inventing a rate, so a comparison across currencies is REFUSED and the
// reason is shown — never a ratio computed with a guess.
// =============================================================================
import { CYCLE_MONTHS, type BillingCycle } from "./modules";
import { toMajor } from "./currency";
import { PLATFORM_HOME_CURRENCY } from "./permissions/fees";

/** A school is a HEAVY storage user at this many times the platform's typical
 *  (median) bytes per pupil… */
export const STORAGE_HEAVY_MULTIPLE = 3;
/** …and only once it stores at least this much, so a tiny school with one
 *  recording is not flagged against a median of almost nothing. */
export const STORAGE_HEAVY_MIN_BYTES = 1024 ** 3;

/** Bytes per pupil on roll, or null when the school has nobody on roll (a
 *  ratio over zero pupils is not "infinitely heavy", it is not a ratio). */
export function bytesPerStudent(totalBytes: number, students: number): number | null {
  return students > 0 ? totalBytes / students : null;
}

/** The median of the per-pupil figures that exist — the platform's "typical". */
export function medianOf(values: Array<number | null>): number | null {
  const v = values.filter((x): x is number => x !== null && Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

/** How many times the typical per-pupil storage this school holds (null when
 *  either side is unknown or the typical is zero). */
export function timesTypical(perStudent: number | null, typical: number | null): number | null {
  if (perStudent === null || typical === null || typical <= 0) return null;
  return perStudent / typical;
}

export function isHeavyStorageUser(totalBytes: number, multiple: number | null): boolean {
  return totalBytes >= STORAGE_HEAVY_MIN_BYTES && multiple !== null && multiple >= STORAGE_HEAVY_MULTIPLE;
}

export type StorageCostVsPrice =
  | { comparable: true; currency: "USD"; monthlyPriceUsd: number; share: number }
  | { comparable: false; reason: string };

/**
 * Storage's estimated monthly cost as a share of what the school pays per
 * month — ONLY when the subscription is priced in USD, the estimate's own
 * currency. Otherwise the reason, in words an operator can act on.
 */
export function storageCostVsPrice(
  estimatedMonthlyUsd: number,
  sub: { priceMinor: number | null; currency: string | null; billingCycle: string | null } | null,
): StorageCostVsPrice {
  if (!sub || sub.priceMinor === null || sub.priceMinor <= 0) {
    return { comparable: false, reason: "No paid subscription price is recorded for this school." };
  }
  const currency = (sub.currency || PLATFORM_HOME_CURRENCY).toUpperCase();
  if (currency !== "USD") {
    return {
      comparable: false,
      reason: `Billed in ${currency}; the storage estimate is in USD and the platform holds no exchange rate, so they are not compared.`,
    };
  }
  const months = CYCLE_MONTHS[(sub.billingCycle ?? "TERM") as BillingCycle] ?? CYCLE_MONTHS.TERM;
  const monthlyPriceUsd = toMajor(sub.priceMinor, "USD") / months;
  return { comparable: true, currency: "USD", monthlyPriceUsd, share: estimatedMonthlyUsd / monthlyPriceUsd };
}
