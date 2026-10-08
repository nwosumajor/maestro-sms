// How an attendance calendar cell LOOKS — one table for every view (a person's
// month, a class's grid, the school board), so green means the same thing
// everywhere. The MEANING of each state is `@sms/types/attendance-calendar`;
// this is only its colour, its letter and its words. Every cell also prints its
// letter, so the calendar reads without colour and on a black-and-white print.
import Link from "next/link";
import { ATTENDANCE_DAY_LETTER, type AttendanceDayState } from "@sms/types";

export const STATE_CLASS: Record<AttendanceDayState, string> = {
  PRESENT: "bg-emerald-500/85 text-white",
  LATE: "bg-amber-400 text-amber-950",
  ABSENT: "bg-red-500/90 text-white",
  EXCUSED: "bg-sky-500/80 text-white",
  ON_LEAVE: "bg-sky-500/80 text-white",
  NOT_RECORDED: "bg-slate-400/60 text-slate-900 dark:text-slate-100",
  PENDING: "border border-dashed border-muted-foreground/60 text-muted-foreground",
  // Outlined, so both still show on the dark theme (a muted fill alone is all
  // but the card's own colour, and no fill at all drew an empty legend swatch).
  NO_SCHOOL: "bg-muted/50 text-muted-foreground/60 ring-1 ring-inset ring-border/60",
  NOT_ON_ROLL: "text-muted-foreground/40 border border-dashed border-border/60",
  FUTURE: "text-muted-foreground/60",
};

export const STATE_LABEL: Record<AttendanceDayState, string> = {
  PRESENT: "Present",
  LATE: "Late",
  ABSENT: "Absent",
  EXCUSED: "Excused",
  ON_LEAVE: "On leave",
  NOT_RECORDED: "No mark — usually no register was taken",
  PENDING: "Today — not marked yet",
  NO_SCHOOL: "No school",
  NOT_ON_ROLL: "Not on the roll",
  FUTURE: "Still to come",
};

export const letter = (s: AttendanceDayState) => ATTENDANCE_DAY_LETTER[s];

/** The key, for the states a view can actually show. */
export function Legend({ states }: { states: AttendanceDayState[] }) {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground" aria-label="Key">
      {states.map((s) => (
        <li key={s} className="flex items-center gap-1.5">
          <span className={`inline-flex h-4 w-4 items-center justify-center rounded text-[10px] font-semibold ${STATE_CLASS[s]}`}>{letter(s)}</span>
          {STATE_LABEL[s]}
        </li>
      ))}
    </ul>
  );
}

/** "‹ September 2026 ›" — links that keep every other query parameter. */
export function MonthNav({
  month,
  base,
  params,
  param = "month",
  locale,
}: {
  month: string;
  base: string;
  params: Record<string, string | undefined>;
  param?: string;
  locale: string;
}) {
  const [y, m] = month.split("-").map(Number);
  const shift = (d: number) => {
    const t = new Date(Date.UTC(y, m - 1 + d, 1));
    return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}`;
  };
  const href = (to: string) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
    q.set(param, to);
    return `${base}?${q.toString()}`;
  };
  const label = new Intl.DateTimeFormat(locale, { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, 1)));
  return (
    <div className="flex items-center gap-2 text-sm">
      <Link href={href(shift(-1))} scroll={false} className="rounded px-2 py-0.5 hover:bg-muted" aria-label="Previous month">
        ‹
      </Link>
      <span className="min-w-[9rem] text-center font-medium">{label}</span>
      <Link href={href(shift(1))} scroll={false} className="rounded px-2 py-0.5 hover:bg-muted" aria-label="Next month">
        ›
      </Link>
    </div>
  );
}
