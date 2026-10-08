// How the operator's storage judgements read — ONE spelling for the ranking,
// the school page and the dashboard card, so "3.2× typical" and "not compared"
// mean the same thing everywhere. Presentational only (no hooks), so server
// components can use it.
import type { OperatorSchoolStorageDto, Serialized } from "@sms/types";
import { STORAGE_HEAVY_MIN_BYTES, STORAGE_HEAVY_MULTIPLE } from "@sms/types";
import { formatBytes } from "./StorageBreakdown";

type Judged = Pick<Serialized<OperatorSchoolStorageDto>, "bytesPerStudent" | "timesTypical" | "heavy" | "students" | "costVsPrice">;

/** Bytes per pupil, or why there is no such figure. */
export function perStudentText(s: Judged): string {
  return s.bytesPerStudent === null ? "no pupils on roll" : `${formatBytes(Math.round(s.bytesPerStudent))} / pupil`;
}

/** "3.2× typical", flagged when heavy. */
export function TimesTypical({ s }: { s: Judged }) {
  if (s.timesTypical === null) return <span className="text-muted-foreground">—</span>;
  const text = `${s.timesTypical.toFixed(1)}× typical`;
  return s.heavy ? (
    <span
      className="rounded bg-destructive/10 px-1.5 py-0.5 text-xs font-medium text-destructive"
      title={`At least ${STORAGE_HEAVY_MULTIPLE}× the platform's typical storage per pupil, and at least ${formatBytes(STORAGE_HEAVY_MIN_BYTES)} in all.`}
    >
      {text} · heavy
    </span>
  ) : (
    <span className="text-muted-foreground">{text}</span>
  );
}

/** Storage cost as a share of the school's monthly price — or, where the two
 *  are in different currencies, a dash whose reason is one hover away (and
 *  stated in full where there is room: `long`). */
export function CostVsPrice({ s, long = false }: { s: Judged; long?: boolean }) {
  const c = s.costVsPrice;
  if (!c.comparable) {
    return long ? <span className="text-muted-foreground">{c.reason}</span> : <span className="text-muted-foreground" title={c.reason}>not compared</span>;
  }
  const pct = c.share * 100;
  const text = `${pct < 0.1 ? "<0.1" : pct.toFixed(pct < 10 ? 1 : 0)}% of $${c.monthlyPriceUsd.toFixed(2)}/month`;
  return <span className={c.share >= 0.5 ? "font-medium text-destructive" : undefined}>{text}</span>;
}
