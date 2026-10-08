// Every class's registers for the month — for school leadership. A cell per
// class per school day: taken (green), MISSED (grey, the day passed with pupils
// on the roll and no marks) or today's still to take. The question it answers is
// "whose registers are not being taken", which an attendance average hides.
import Link from "next/link";
import type { SchoolAttendanceMonthDto, Serialized } from "@sms/types";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { DisplayRegion } from "@/lib/format";
import { MonthNav } from "./calendar-look";

const CELL: Record<"TAKEN" | "MISSED" | "PENDING" | "NONE", { cls: string; label: string; mark: string }> = {
  TAKEN: { cls: "bg-emerald-500/85 text-white", label: "Register taken", mark: "✓" },
  MISSED: { cls: "bg-slate-400/60 text-slate-900 dark:text-slate-100", label: "No register taken", mark: "–" },
  PENDING: { cls: "border border-dashed border-muted-foreground/60 text-muted-foreground", label: "Today — not taken yet", mark: "·" },
  NONE: { cls: "bg-muted/40", label: "No register due", mark: "" },
};

export function SchoolMonthBoard({
  data,
  region,
  base,
  params,
}: {
  data: Serialized<SchoolAttendanceMonthDto> | null;
  region: DisplayRegion;
  base: string;
  params: Record<string, string | undefined>;
}) {
  if (!data) {
    return (
      <Card>
        <CardContent className="py-4 text-sm text-destructive">The school&rsquo;s register board could not be loaded — reload to try again.</CardContent>
      </Card>
    );
  }
  const rows = [...data.rows].sort((a, b) => b.missed - a.missed || a.className.localeCompare(b.className));
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 space-y-0">
        <div>
          <CardTitle className="text-base">Registers this month, every class</CardTitle>
          <CardDescription>
            {data.missed === 0
              ? "No register has been missed this month."
              : `${data.missed} register${data.missed === 1 ? "" : "s"} missed this month — classes with the most first. A missed register leaves every pupil in it unrecorded for that day.`}
          </CardDescription>
        </div>
        <MonthNav month={data.month} base={base} params={params} locale={region.locale} />
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="overflow-x-auto">
          <table className="border-separate border-spacing-0.5 text-[11px]">
            <thead>
              <tr>
                <th className="sticky left-0 z-10 bg-card pr-2 text-left font-medium text-muted-foreground">Class (class teacher)</th>
                {data.days.map((d) => (
                  <th key={d.date} title={d.noSchoolReason ?? ""} className={`w-6 text-center font-normal ${d.date === data.today ? "text-primary" : "text-muted-foreground"}`}>
                    {Number(d.date.slice(8))}
                  </th>
                ))}
                <th className="pl-2 text-right font-medium text-muted-foreground">Missed</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.classId}>
                  <td className="sticky left-0 z-10 max-w-[16rem] truncate bg-card pr-2">
                    <Link href={`/attendance?gridClass=${r.classId}&month=${data.month}`} className="hover:underline">
                      {r.className}
                    </Link>
                    <span className="text-muted-foreground"> ({r.teacher ?? "no class teacher"})</span>
                  </td>
                  {r.registers.map((x, i) => (
                    <td key={data.days[i].date} title={`${r.className}, ${data.days[i].date}: ${CELL[x].label}`} className={`h-6 w-6 rounded text-center font-semibold ${CELL[x].cls}`}>
                      {CELL[x].mark}
                    </td>
                  ))}
                  <td className={`pl-2 text-right tabular-nums ${r.missed > 0 ? "font-semibold" : "text-muted-foreground"}`}>{r.missed}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {(["TAKEN", "MISSED", "PENDING", "NONE"] as const).map((k) => (
            <li key={k} className="flex items-center gap-1.5">
              <span className={`inline-flex h-4 w-4 items-center justify-center rounded text-[10px] font-semibold ${CELL[k].cls}`}>{CELL[k].mark}</span>
              {CELL[k].label}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
