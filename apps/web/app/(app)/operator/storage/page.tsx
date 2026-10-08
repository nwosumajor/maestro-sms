import type { Serialized, StorageUsagePageDto } from "@sms/types";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { StorageBreakdown, formatBytes } from "@/components/storage/StorageBreakdown";
import { dateTime, regionOf } from "@/lib/format";
import { CostVsPrice, TimesTypical, perStudentText } from "@/components/storage/storage-judgement";

export const dynamic = "force-dynamic";

// Storage per school, largest first. Sizes and counts only — no file names and
// no people — counted from the rows that record each file, because the bucket
// is shared and cannot be listed. Platform totals are never narrowed by the page.
export default async function OperatorStoragePage({ searchParams }: { searchParams?: Promise<{ page?: string; sort?: string }> }) {
  const session = await auth();
  const user = session!.user;
  if (!hasPermission(user.permissions, "platform.tenants.read")) redirect("/dashboard");
  const sp = (await searchParams) ?? {};
  const page = Math.max(1, Number(sp.page) || 1);
  // Two orders over ONE cached ranking: largest first, or heaviest PER PUPIL —
  // the one that finds a small school filming everything in 1080p.
  const sort = sp.sort === "perStudent" ? "perStudent" : "size";
  const params = (p: number) => new URLSearchParams({ ...(sort === "size" ? {} : { sort }), ...(p > 1 ? { page: String(p) } : {}) }).toString();
  const data = await apiGet<Serialized<StorageUsagePageDto>>(`/operator/storage?${params(page)}`);
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="operatorstorage" permissions={user.permissions}>
      <div className="space-y-6">
        <PageHeader
          title="Storage"
          subtitle={
            <>
              What every school keeps on the platform&rsquo;s storage. Documents move to archive storage after a year,
              approval attachments are removed six years after they are decided, and lesson recordings at the end of
              their school year.
            </>
          }
        />
        {data === null ? (
          <p className="text-sm text-destructive">
            The storage report could not be loaded. This is not a report that nothing is stored — reload to try again.
          </p>
        ) : (
          <>
            <Card>
              <CardHeader>
                <CardTitle className="text-base">The whole platform</CardTitle>
                {/* ONE aggregate over every file row, reused for a few minutes —
                    said, so a file added a minute ago is not read as missing. */}
                <p className="text-xs text-muted-foreground">
                  Figures as of {dateTime(data.computedAt, regionOf(user))} — recounted every{" "}
                  {Math.round(data.refreshSeconds / 60)} minutes.
                </p>
              </CardHeader>
              <CardContent>
                <StorageBreakdown usage={data.platform} />
                <p className="mt-3 text-sm text-muted-foreground">
                  Typical per pupil:{" "}
                  <span className="font-medium text-foreground">
                    {data.typicalBytesPerStudent === null ? "not known yet (no school with pupils stores files)" : formatBytes(Math.round(data.typicalBytesPerStudent))}
                  </span>{" "}
                  (median across schools).{" "}
                  {data.heavyCount > 0 ? (
                    <Link href="/operator/storage?sort=perStudent" className="font-medium text-destructive hover:underline">
                      {data.heavyCount.toLocaleString()} heavy {data.heavyCount === 1 ? "user" : "users"} →
                    </Link>
                  ) : (
                    "No school is a heavy user."
                  )}
                </p>
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle className="text-base">
                  By school, {sort === "size" ? "largest first" : "heaviest per pupil first"} ({data.total.toLocaleString()})
                </CardTitle>
                <div className="flex gap-3 text-sm">
                  {sort === "size" ? <span className="font-medium">Largest</span> : <Link href="/operator/storage" className="hover:underline">Largest</Link>}
                  {sort === "perStudent" ? (
                    <span className="font-medium">Heaviest per pupil</span>
                  ) : (
                    <Link href="/operator/storage?sort=perStudent" className="hover:underline">Heaviest per pupil</Link>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  Storage cost is compared with a school&rsquo;s price only where both are in USD — the platform holds no exchange rate.
                </p>
              </CardHeader>
              <CardContent>
                {data.items.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No school has stored a file yet.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead className="border-b border-border text-left text-muted-foreground">
                        <tr>
                          <th className="py-2 pr-3 font-medium">School</th>
                          <th className="py-2 pr-3 text-right font-medium">Size</th>
                          <th className="py-2 pr-3 text-right font-medium">Files</th>
                          <th className="py-2 pr-3 text-right font-medium">Size not recorded</th>
                          <th className="py-2 pr-3 font-medium">Largest kind</th>
                          <th className="py-2 pr-3 text-right font-medium">Pupils</th>
                          <th className="py-2 pr-3 text-right font-medium">Per pupil</th>
                          <th className="py-2 pr-3 font-medium">vs typical</th>
                          <th className="py-2 pr-3 text-right font-medium">≈ $/month</th>
                          <th className="py-2 font-medium">of price</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.items.map((s) => {
                          const top = [...s.categories].sort((a, b) => b.bytes - a.bytes)[0];
                          return (
                            <tr key={s.schoolId} className="border-b border-border last:border-0">
                              <td className="py-2 pr-3">
                                <Link href={`/operator/schools/${s.schoolId}`} className="hover:underline">
                                  {s.schoolName}
                                </Link>
                              </td>
                              <td className="py-2 pr-3 text-right tabular-nums">{formatBytes(s.totalBytes)}</td>
                              <td className="py-2 pr-3 text-right tabular-nums">{s.totalFiles.toLocaleString()}</td>
                              <td className="py-2 pr-3 text-right tabular-nums">{s.unsizedFiles ? s.unsizedFiles.toLocaleString() : "—"}</td>
                              <td className="py-2 pr-3 text-muted-foreground">{top && top.bytes > 0 ? top.label : "—"}</td>
                              <td className="py-2 pr-3 text-right tabular-nums">{s.students.toLocaleString()}</td>
                              <td className="py-2 pr-3 text-right tabular-nums">{perStudentText(s)}</td>
                              <td className="py-2 pr-3"><TimesTypical s={s} /></td>
                              <td className="py-2 pr-3 text-right tabular-nums">{s.estimatedMonthlyUsd.toFixed(2)}</td>
                              <td className="py-2"><CostVsPrice s={s} /></td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
                {pages > 1 && (
                  <div className="mt-3 flex items-center gap-3 text-sm">
                    {page > 1 && <Link href={`/operator/storage?${params(page - 1)}`} className="hover:underline">← Previous</Link>}
                    <span className="text-muted-foreground">Page {page} of {pages}</span>
                    {page < pages && <Link href={`/operator/storage?${params(page + 1)}`} className="hover:underline">Next →</Link>}
                  </div>
                )}
              </CardContent>
            </Card>
          </>
        )}
      </div>
    </AppShell>
  );
}
