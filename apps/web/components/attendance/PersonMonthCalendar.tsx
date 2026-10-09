// One person's month — a pupil or a member of staff — one cell per day, laid
// out Monday to Sunday. Presentational only (the page fetches), so a server page
// can render it and month navigation is an ordinary link.
import type { AttendanceCalendarDto, Serialized } from "@sms/types";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { timeOfDay, type DisplayRegion } from "@/lib/format";
import { Legend, MonthNav, STATE_CLASS, STATE_LABEL, letter } from "./calendar-look";

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export function PersonMonthCalendar({
  data,
  region,
  base,
  params,
  title,
}: {
  data: Serialized<AttendanceCalendarDto> | null;
  region: DisplayRegion;
  /** Where month navigation points, and the other parameters it keeps. */
  base: string;
  params: Record<string, string | undefined>;
  title?: string;
}) {
  if (!data) {
    return (
      <Card>
        <CardContent className="py-4 text-sm text-destructive">
          The attendance calendar could not be loaded. That is not a report that nothing was recorded — reload to try again.
        </CardContent>
      </Card>
    );
  }
  const staff = data.subject.kind === "STAFF";
  // Monday-first: how many blanks before the 1st.
  const lead = (new Date(`${data.days[0].date}T00:00:00.000Z`).getUTCDay() + 6) % 7;
  const t = data.totals;
  const tip = (d: (typeof data.days)[number]) =>
    [
      `${d.date}: ${STATE_LABEL[d.state]}`,
      d.noSchoolReason && d.state === "NO_SCHOOL" ? d.noSchoolReason : null,
      d.arrivedAt ? `${staff ? "Clocked in" : "Arrived"} ${timeOfDay(d.arrivedAt, region)}` : null,
      d.leftAt ? `Clocked out ${timeOfDay(d.leftAt, region)}` : null,
      d.markedBy ? `Recorded by ${d.markedBy}` : null,
      d.note,
    ]
      .filter(Boolean)
      .join("\n");
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 space-y-0">
        <div>
          <CardTitle className="text-base">{title ?? `${data.subject.name} — attendance by day`}</CardTitle>
          <CardDescription>
            {data.resumption.time
              ? `Late means arriving after ${data.resumption.time}${data.resumption.graceMinutes ? ` (+${data.resumption.graceMinutes} min grace)` : ""}, on the school's clock.`
              : staff
                ? "Late is judged against the staff resumption time."
                : "No pupil resumption time is set, so only a teacher marks a pupil late."}
          </CardDescription>
        </div>
        <MonthNav month={data.month} base={base} params={params} locale={region.locale} />
      </CardHeader>
      <CardContent className="space-y-3">
        {data.noTermDates && (
          <p className="text-xs text-muted-foreground">
            The school has not dated its terms yet, so every open weekday is treated as a school day.
          </p>
        )}
        <div className="grid grid-cols-7 gap-1 text-center text-xs" role="grid" aria-label={`Attendance for ${data.month}`}>
          {WEEKDAYS.map((w) => (
            <div key={w} className="pb-1 font-medium text-muted-foreground">
              {w}
            </div>
          ))}
          {Array.from({ length: lead }, (_, i) => (
            <div key={`lead-${i}`} />
          ))}
          {data.days.map((d) => (
            <div
              key={d.date}
              title={tip(d)}
              aria-label={tip(d).replace(/\n/g, ". ")}
              className={`flex h-12 flex-col items-center justify-center rounded-md ${STATE_CLASS[d.state]} ${d.date === data.today ? "ring-2 ring-primary ring-offset-1 ring-offset-background" : ""}`}
            >
              <span className="text-[11px] leading-none opacity-80">{Number(d.date.slice(8))}</span>
              <span className="text-sm font-semibold leading-tight">{letter(d.state)}</span>
            </div>
          ))}
        </div>
        <Legend states={staff ? ["PRESENT", "LATE", "ABSENT", "ON_LEAVE", "NOT_RECORDED", "PENDING", "NO_SCHOOL"] : ["PRESENT", "LATE", "ABSENT", "EXCUSED", "NOT_RECORDED", "PENDING", "NO_SCHOOL", "NOT_ON_ROLL"]} />
        <p className="text-sm">
          <span className="font-medium">{t.schoolDays}</span> school days so far · present {t.present} · late {t.late} · absent {t.absent}
          {staff ? ` · on leave ${t.onLeave}` : ` · excused ${t.excused}`}
          {t.notRecorded > 0 && <> · <span className="font-medium">no mark on {t.notRecorded}</span></>}
          {t.attendancePct !== null && <> · attendance <span className="font-medium">{t.attendancePct}%</span></>}
          {t.punctualityPct !== null && <> · on time <span className="font-medium">{t.punctualityPct}%</span></>}
        </p>
        {t.notRecorded > 0 && !staff && (
          <p className="text-xs text-muted-foreground">
            A grey day is a school day with no mark for {data.subject.name} — usually because no register was taken for the class
            that day. It is not counted as an absence, and it is not counted in the attendance figure. (The record below counts only
            registers that were taken without them, so its &ldquo;not recorded&rdquo; can be smaller.)
          </p>
        )}
      </CardContent>
    </Card>
  );
}
