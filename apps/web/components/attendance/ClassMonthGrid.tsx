// A class's month — the paper register sheet. Pupils down the side, days across,
// the same colours as a pupil's own calendar. The header row says whether each
// day's register was taken; a school day nobody took shows as a grey column, so
// "the teacher forgot" is visible at a glance rather than buried in a rate.
import Link from "next/link";
import type { ClassAttendanceMonthDto, Serialized } from "@sms/types";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { DisplayRegion } from "@/lib/format";
import { Legend, MonthNav, STATE_CLASS, STATE_LABEL, letter } from "./calendar-look";

const WD = ["S", "M", "T", "W", "T", "F", "S"];

export function ClassMonthGrid({
  data,
  region,
  base,
  params,
  picker,
}: {
  data: Serialized<ClassAttendanceMonthDto> | null;
  region: DisplayRegion;
  base: string;
  params: Record<string, string | undefined>;
  /** The class chooser, rendered by the page (it knows which classes are yours). */
  picker?: React.ReactNode;
}) {
  if (!data) {
    return (
      <Card>
        <CardContent className="space-y-2 py-4 text-sm">
          {picker}
          <p className="text-destructive">This class&rsquo;s month could not be loaded — reload to try again.</p>
        </CardContent>
      </Card>
    );
  }
  const missed = data.columns.filter((c) => c.kind === "SCHOOL" && !c.taken && c.notRecorded > 0);
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 space-y-0">
        <div>
          <CardTitle className="text-base">{data.className} — the month&rsquo;s register</CardTitle>
          <CardDescription>
            {missed.length === 0
              ? "Every school day so far has a register."
              : `${missed.length} school day${missed.length === 1 ? "" : "s"} with no register taken — shown grey.`}
          </CardDescription>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {picker}
          <MonthNav month={data.month} base={base} params={params} locale={region.locale} />
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {data.rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nobody was on this class&rsquo;s roll this month.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="border-separate border-spacing-0.5 text-[11px]">
              <thead>
                <tr>
                  <th className="sticky left-0 z-10 bg-card pr-2 text-left font-medium text-muted-foreground">Pupil</th>
                  {data.columns.map((c) => {
                    const d = new Date(`${c.date}T00:00:00.000Z`);
                    const notTaken = c.kind === "SCHOOL" && !c.taken && c.notRecorded > 0;
                    return (
                      <th
                        key={c.date}
                        title={
                          c.noSchoolReason ??
                          (c.taken ? `Register taken${c.takenBy ? ` by ${c.takenBy}` : ""} — P ${c.present}, L ${c.late}, A ${c.absent}` : notTaken ? "No register taken" : "")
                        }
                        className={`w-6 text-center font-normal ${c.date === data.today ? "text-primary" : "text-muted-foreground"} ${notTaken ? "rounded bg-slate-400/40" : ""}`}
                      >
                        <div>{WD[d.getUTCDay()]}</div>
                        <div className="font-medium">{d.getUTCDate()}</div>
                      </th>
                    );
                  })}
                  <th className="pl-2 text-right font-medium text-muted-foreground">Attend.</th>
                  <th className="pl-2 text-right font-medium text-muted-foreground">On time</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((r) => (
                  <tr key={r.studentId}>
                    <td className="sticky left-0 z-10 max-w-[12rem] truncate bg-card pr-2">
                      <Link href={`/attendance?studentId=${r.studentId}`} className="hover:underline">
                        {r.name}
                      </Link>
                    </td>
                    {r.states.map((s, i) => (
                      <td
                        key={data.columns[i].date}
                        title={`${r.name}, ${data.columns[i].date}: ${STATE_LABEL[s]}`}
                        className={`h-6 w-6 rounded text-center font-semibold ${STATE_CLASS[s]}`}
                      >
                        {letter(s)}
                      </td>
                    ))}
                    <td className="pl-2 text-right tabular-nums">{r.totals.attendancePct === null ? "—" : `${r.totals.attendancePct}%`}</td>
                    <td className="pl-2 text-right tabular-nums">{r.totals.punctualityPct === null ? "—" : `${r.totals.punctualityPct}%`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <Legend states={["PRESENT", "LATE", "ABSENT", "EXCUSED", "NOT_RECORDED", "PENDING", "NO_SCHOOL", "NOT_ON_ROLL"]} />
      </CardContent>
    </Card>
  );
}
