// =============================================================================
// Storage on the operator dashboard — where the platform's storage goes
// =============================================================================
// Reads the SAME cached ranking as /operator/storage (two orders of it), so it
// costs the dashboard nothing beyond what the storage page already computed.
// The heaviest list is per PUPIL, not per school: bytes alone rank the biggest
// schools first, which is no news; a small school storing far more per pupil
// than is usual is the one worth a look.
import Link from "next/link";
import type { Serialized, StorageUsagePageDto } from "@sms/types";
import { CardReadProblem } from "./CardReadProblem";
import type { CardRead } from "@/lib/card-read";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Kpi } from "@/components/charts/charts";
import { formatBytes } from "@/components/storage/StorageBreakdown";
import { CostVsPrice, TimesTypical, perStudentText } from "@/components/storage/storage-judgement";
import { dateTime, type DisplayRegion } from "@/lib/format";

type Page = Serialized<StorageUsagePageDto>;

export function StorageAnalytics({ read, region }: { read: CardRead<{ bySize: Page; byPerStudent: Page }>; region: DisplayRegion }) {
  if (read.state !== "ok") return <CardReadProblem title="Storage" read={read} />;
  const { bySize, byPerStudent } = read.data;
  const top = bySize.items.slice(0, 5);
  const heavy = byPerStudent.items.filter((s) => s.heavy).slice(0, 5);
  return (
    <Card>
      <CardHeader className="flex flex-row items-baseline justify-between gap-3 space-y-0">
        <div>
          <CardTitle className="text-base">Storage</CardTitle>
          <CardDescription>
            As of {dateTime(bySize.computedAt, region)} — recounted every {Math.round(bySize.refreshSeconds / 60)} minutes.
          </CardDescription>
        </div>
        <Link href="/operator/storage" className="text-sm hover:underline">
          Every school →
        </Link>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="grid gap-3 sm:grid-cols-4">
          <Kpi label="Stored" value={formatBytes(bySize.platform.totalBytes)} sub={`${bySize.platform.totalFiles.toLocaleString()} files`} />
          <Kpi label="≈ Cost / month" value={`$${bySize.platform.estimatedMonthlyUsd.toFixed(2)}`} sub="S3 list price — an upper bound" />
          <Kpi
            label="Typical / pupil"
            value={bySize.typicalBytesPerStudent === null ? "—" : formatBytes(Math.round(bySize.typicalBytesPerStudent))}
            sub="median across schools"
          />
          <Kpi label="Heavy users" value={bySize.heavyCount.toLocaleString()} sub="far above typical per pupil" />
        </div>
        <div className="grid gap-5 lg:grid-cols-2">
          <div>
            <p className="mb-2 text-sm font-medium">Largest schools</p>
            {top.length === 0 ? (
              <p className="text-sm text-muted-foreground">No school has stored a file yet.</p>
            ) : (
              <ul className="space-y-1.5 text-sm">
                {top.map((s) => (
                  <li key={s.schoolId} className="flex justify-between gap-3">
                    <Link href={`/operator/schools/${s.schoolId}`} className="truncate hover:underline">
                      {s.schoolName}
                    </Link>
                    <span className="tnum shrink-0 text-muted-foreground">{formatBytes(s.totalBytes)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div>
            <p className="mb-2 text-sm font-medium">Heaviest per pupil</p>
            {heavy.length === 0 ? (
              <p className="text-sm text-muted-foreground">No school stores far more per pupil than is typical.</p>
            ) : (
              <ul className="space-y-1.5 text-sm">
                {heavy.map((s) => (
                  <li key={s.schoolId} className="flex flex-wrap items-baseline justify-between gap-x-3">
                    <Link href={`/operator/schools/${s.schoolId}`} className="truncate hover:underline">
                      {s.schoolName}
                    </Link>
                    <span className="flex shrink-0 items-baseline gap-2 text-xs">
                      <span className="text-muted-foreground">{perStudentText(s)}</span>
                      <TimesTypical s={s} />
                      <CostVsPrice s={s} />
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
