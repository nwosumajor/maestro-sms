import Link from "next/link";
import {
  CALENDAR_KINDS,
  CALENDAR_KIND_LABELS,
  type CalendarKind,
  type CalendarMonthDto,
  type Serialized,
} from "@sms/types";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Card, CardContent } from "@/components/ui/card";
import { EventActions } from "./EventActions";

type Month = Serialized<CalendarMonthDto>;
type Item = Month["items"][number];

// =============================================================================
// The month grid — every day of the month, coloured by what is on it
// =============================================================================
// A SERVER component: the grid and the selected day are links (`?month=`,
// `?day=`), so it works without JavaScript, ships none, and the back button
// walks the months. Only an event's Edit/Delete is a client island.
//
// COLOUR IS NEVER THE ONLY SIGNAL. Every mark carries its kind in text (the
// chip label, or the screen-reader name on a dot), and the legend spells the
// colours out, so the calendar reads the same to a colour-blind teacher and in
// the dark theme.
// =============================================================================

/** Literal class names, so Tailwind keeps them. One entry per kind (compile-checked). */
const KIND_STYLE: Record<CalendarKind, { dot: string; chip: string; tint: string }> = {
  EVENT: { dot: "bg-cal-event", chip: "border-l-cal-event bg-cal-event/10", tint: "bg-cal-event/10" },
  MEETING: { dot: "bg-cal-meeting", chip: "border-l-cal-meeting bg-cal-meeting/10", tint: "bg-cal-meeting/10" },
  EXAM: { dot: "bg-cal-exam", chip: "border-l-cal-exam bg-cal-exam/10", tint: "bg-cal-exam/10" },
  TEST: { dot: "bg-cal-test", chip: "border-l-cal-test bg-cal-test/10", tint: "bg-cal-test/10" },
  HOLIDAY: { dot: "bg-cal-holiday", chip: "border-l-cal-holiday bg-cal-holiday/10", tint: "bg-cal-holiday/15" },
  VACATION: { dot: "bg-cal-vacation", chip: "border-l-cal-vacation bg-cal-vacation/10", tint: "bg-cal-vacation/15" },
  TERM: { dot: "bg-cal-term", chip: "border-l-cal-term bg-cal-term/10", tint: "bg-cal-term/10" },
};

/** A day the school is closed: shaded across the whole cell, not just a chip. */
const SHADES_THE_DAY: ReadonlySet<CalendarKind> = new Set(["HOLIDAY", "VACATION"]);
/** Chips drawn in a cell before "+N more". */
const CHIPS_PER_DAY = 3;

const addDays = (day: string, n: number) => {
  const t = new Date(`${day}T00:00:00.000Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};
const shiftMonth = (month: string, n: number) => {
  const t = new Date(`${month}-01T00:00:00.000Z`);
  t.setUTCMonth(t.getUTCMonth() + n);
  return t.toISOString().slice(0, 7);
};
/** Monday = 0 … Sunday = 6, for a `YYYY-MM-DD`. */
const weekdayMon0 = (day: string) => (new Date(`${day}T00:00:00.000Z`).getUTCDay() + 6) % 7;

export function MonthCalendar({
  data,
  selectedDay,
  locale,
}: {
  data: Month;
  /** `YYYY-MM-DD` from `?day=`, or null. */
  selectedDay: string | null;
  locale: string;
}) {
  const { month, today, items } = data;
  const first = `${month}-01`;
  const next = `${shiftMonth(month, 1)}-01`;
  const last = addDays(next, -1);
  // Dates rendered in UTC on purpose: they are already the SCHOOL's days, and a
  // zone conversion here would shift them (and differ server vs browser).
  const fmt = (opts: Intl.DateTimeFormatOptions, day: string) => {
    try {
      return new Intl.DateTimeFormat(locale, { ...opts, timeZone: "UTC" }).format(new Date(`${day}T00:00:00.000Z`));
    } catch {
      return new Intl.DateTimeFormat("en-GB", { ...opts, timeZone: "UTC" }).format(new Date(`${day}T00:00:00.000Z`));
    }
  };
  const title = fmt({ month: "long", year: "numeric" }, first);
  // Mon 6 Jan 2025 is a Monday: walk seven days from it for the weekday heads.
  const weekdays = Array.from({ length: 7 }, (_, i) => fmt({ weekday: "short" }, addDays("2025-01-06", i)));

  // Every day of the grid: leading days of the previous month, the month, trailing days.
  const lead = weekdayMon0(first);
  const cells: string[] = [];
  for (let d = addDays(first, -lead); cells.length < lead || d <= last || cells.length % 7 !== 0; d = addDays(d, 1)) {
    cells.push(d);
  }

  // Items per day — a multi-day item lands on each day it covers. Bounded by
  // the month (≤ 31 days × the response's own items).
  const byDay = new Map<string, Item[]>();
  for (const it of items) {
    const from = it.date < first ? first : it.date;
    const to = it.endDate > last ? last : it.endDate;
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const list = byDay.get(d) ?? [];
      list.push(it);
      byDay.set(d, list);
    }
  }
  const kindsPresent = CALENDAR_KINDS.filter((k) => items.some((i) => i.kind === k));
  const day = selectedDay && selectedDay >= first && selectedDay <= last
    ? selectedDay
    : today >= first && today <= last
      ? today
      : null;
  const dayItems = day ? (byDay.get(day) ?? []) : [];
  const href = (m: string, d?: string) => `/calendar?month=${m}${d ? `&day=${d}` : ""}`;

  return (
    <Card>
      <CardContent className="space-y-4 p-3 sm:p-4">
        {/* Header: the month, and the way to the next and previous ones. */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-display text-lg font-semibold">{title}</h2>
          <nav className="flex items-center gap-1" aria-label="Change month">
            <Link scroll={false} href={href(shiftMonth(month, -1))} className="rounded-md border border-input px-3 py-1.5 text-sm hover:bg-accent" aria-label="Previous month">‹</Link>
            <Link scroll={false} href={href(today.slice(0, 7), today)} className="rounded-md border border-input px-3 py-1.5 text-sm hover:bg-accent">Today</Link>
            <Link scroll={false} href={href(shiftMonth(month, 1))} className="rounded-md border border-input px-3 py-1.5 text-sm hover:bg-accent" aria-label="Next month">›</Link>
          </nav>
        </div>

        {/* Legend: every kind with its colour AND its name. */}
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground" aria-label="Legend">
          {CALENDAR_KINDS.map((k) => (
            <li key={k} className={`flex items-center gap-1.5 ${kindsPresent.includes(k) ? "" : "opacity-50"}`}>
              <span className={`inline-block h-2.5 w-2.5 rounded-full ${KIND_STYLE[k].dot}`} aria-hidden />
              {CALENDAR_KIND_LABELS[k]}
            </li>
          ))}
        </ul>

        {(data.unavailable.length > 0 || data.gaps.length > 0) && (
          <Alert variant="info">
            <AlertTitle>This month may hold more than is shown</AlertTitle>
            <AlertDescription>
              {data.unavailable.length > 0 && (
                <span className="block">
                  Could not load: {data.unavailable.map((k) => CALENDAR_KIND_LABELS[k].toLowerCase() + "s").join(", ")}. Reload to try again.
                </span>
              )}
              {data.gaps.map((g) => (
                <span key={g.kind} className="block">
                  Showing {g.shown} of {g.total} {CALENDAR_KIND_LABELS[g.kind].toLowerCase()}s this month
                  {g.href ? <> — <Link href={g.href} className="underline">see them all</Link></> : null}.
                </span>
              ))}
            </AlertDescription>
          </Alert>
        )}

        {/* The grid. 7 columns at every width; chips become dots on a phone. */}
        <div className="grid grid-cols-7 overflow-hidden rounded-md border border-border text-xs">
          {weekdays.map((w) => (
            <div key={w} aria-hidden className="border-b border-border bg-muted/50 px-1 py-1.5 text-center font-medium text-muted-foreground">
              {w}
            </div>
          ))}
          {cells.map((d) => {
            const inMonth = d >= first && d <= last;
            const list = byDay.get(d) ?? [];
            const shade = list.find((i) => SHADES_THE_DAY.has(i.kind));
            const isToday = d === today;
            const isSel = d === day;
            const label = `${fmt({ weekday: "long", day: "numeric", month: "long" }, d)}${list.length ? `: ${list.length} item${list.length === 1 ? "" : "s"}` : ""}${isToday ? " (today)" : ""}${isSel ? " (selected)" : ""}`;
            if (!inMonth) {
              return <div key={d} aria-hidden className="min-h-[3.25rem] border-b border-r border-border bg-muted/20 p-1 text-muted-foreground/50 sm:min-h-[6rem]">{Number(d.slice(8))}</div>;
            }
            return (
              <Link
                key={d}
                scroll={false}
                href={href(month, d)}
                aria-label={label}
                aria-current={isToday ? "date" : undefined}
                className={`group flex min-h-[3.25rem] flex-col gap-0.5 border-b border-r border-border p-1 text-left hover:bg-accent/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring sm:min-h-[6rem] ${shade ? KIND_STYLE[shade.kind].tint : ""} ${isSel ? "ring-2 ring-inset ring-primary" : ""}`}
              >
                <span className={`inline-flex h-5 w-5 items-center justify-center rounded-full text-[11px] ${isToday ? "bg-primary font-semibold text-primary-foreground" : ""}`}>
                  {Number(d.slice(8))}
                </span>
                {/* Phone: a dot per kind present. */}
                <span className="flex flex-wrap gap-0.5 sm:hidden" aria-hidden>
                  {CALENDAR_KINDS.filter((k) => list.some((i) => i.kind === k)).map((k) => (
                    <span key={k} className={`h-1.5 w-1.5 rounded-full ${KIND_STYLE[k].dot}`} />
                  ))}
                </span>
                {/* Wider: labelled chips, then "+N more". */}
                <span className="hidden flex-col gap-0.5 sm:flex">
                  {list.slice(0, CHIPS_PER_DAY).map((i) => (
                    <span key={i.key} className={`truncate rounded-sm border-l-2 px-1 py-px leading-tight ${KIND_STYLE[i.kind].chip}`} title={`${CALENDAR_KIND_LABELS[i.kind]}: ${i.title}`}>
                      {i.time ? <span className="text-muted-foreground">{i.time} </span> : null}
                      {i.title}
                    </span>
                  ))}
                  {list.length > CHIPS_PER_DAY && (
                    <span className="px-1 text-muted-foreground">+{list.length - CHIPS_PER_DAY} more</span>
                  )}
                </span>
              </Link>
            );
          })}
        </div>

        {/* The chosen day, in full. */}
        {day && (
          <section aria-labelledby="cal-day-title" className="space-y-2">
            <h3 id="cal-day-title" className="text-sm font-semibold">
              {fmt({ weekday: "long", day: "numeric", month: "long", year: "numeric" }, day)}
            </h3>
            {dayItems.length === 0 ? (
              <p className="text-sm text-muted-foreground">Nothing on this day.</p>
            ) : (
              <ul className="space-y-2">
                {dayItems.map((i) => (
                  <li key={i.key} className={`flex flex-wrap items-start justify-between gap-2 rounded-md border-l-4 bg-muted/30 p-2.5 ${KIND_STYLE[i.kind].chip}`}>
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-muted-foreground">
                        {CALENDAR_KIND_LABELS[i.kind]}
                        {i.time ? ` · ${i.time}` : ""}
                        {i.endDate !== i.date ? ` · until ${fmt({ day: "numeric", month: "short" }, i.endDate)}` : ""}
                      </div>
                      <div className="font-medium">{i.title}</div>
                      {i.detail && <div className="text-sm text-muted-foreground">{i.detail}</div>}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {i.href && <Link href={i.href} className="text-sm underline underline-offset-2">Open</Link>}
                    </div>
                    {i.editable && <EventActions event={i.editable} />}
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </CardContent>
    </Card>
  );
}
