// =============================================================================
// One school's storage, on the operator's school page
// =============================================================================
// The ranking at /operator/storage says where a school stands; this says what
// is in it and whether it will fall away: the breakdown, the figure per pupil
// against the platform's typical, storage cost against the price (only where
// both are USD), and the rule that removes each kind of file. Server-rendered;
// `null` means the read FAILED, which is said rather than drawn as empty.
import Link from "next/link";
import type { OperatorSchoolStoragePageDto, Serialized } from "@sms/types";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { StorageBreakdown, formatBytes } from "@/components/storage/StorageBreakdown";
import { CostVsPrice, TimesTypical, perStudentText } from "@/components/storage/storage-judgement";
import { dateTime, type DisplayRegion } from "@/lib/format";

export function OperatorSchoolStorage({ data, region }: { data: Serialized<OperatorSchoolStoragePageDto> | null; region: DisplayRegion }) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-baseline justify-between gap-3 space-y-0">
        <CardTitle className="text-base">Storage</CardTitle>
        <Link href="/operator/storage" className="text-sm hover:underline">
          Every school →
        </Link>
      </CardHeader>
      <CardContent className="space-y-4">
        {data === null ? (
          <p className="text-sm text-destructive">
            This school&rsquo;s storage could not be read. That is not a report that it stores nothing — reload to try again.
          </p>
        ) : (
          <>
            <div className="grid gap-3 text-sm sm:grid-cols-3">
              <div>
                <div className="text-xs text-muted-foreground">Per pupil ({data.school.students.toLocaleString()} on roll)</div>
                <div className="font-medium">{perStudentText(data.school)}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">
                  Against the platform&rsquo;s typical{" "}
                  {data.typicalBytesPerStudent === null ? "" : `(${formatBytes(Math.round(data.typicalBytesPerStudent))} / pupil)`}
                </div>
                <div>
                  <TimesTypical s={data.school} />
                </div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">Storage cost against the price</div>
                <div>
                  <CostVsPrice s={data.school} long />
                </div>
              </div>
            </div>
            <StorageBreakdown usage={data.school} />
            <details className="text-sm">
              <summary className="cursor-pointer text-muted-foreground">What removes each kind of file</summary>
              <ul className="mt-2 space-y-1">
                {data.retention.map((r) => (
                  <li key={r.key}>
                    <span className="font-medium">{data.school.categories.find((c) => c.key === r.key)?.label ?? r.key}:</span>{" "}
                    <span className="text-muted-foreground">{r.rule}</span>
                  </li>
                ))}
              </ul>
            </details>
            <p className="text-xs text-muted-foreground">
              This school&rsquo;s figures are live; the typical figure is the platform&rsquo;s, as of{" "}
              {dateTime(data.typicalComputedAt, region)}.
            </p>
          </>
        )}
      </CardContent>
    </Card>
  );
}
