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

export const dynamic = "force-dynamic";

// Storage per school, largest first. Sizes and counts only — no file names and
// no people — counted from the rows that record each file, because the bucket
// is shared and cannot be listed. Platform totals are never narrowed by the page.
export default async function OperatorStoragePage({ searchParams }: { searchParams?: Promise<{ page?: string }> }) {
  const session = await auth();
  const user = session!.user;
  if (!hasPermission(user.permissions, "platform.tenants.read")) redirect("/dashboard");
  const sp = (await searchParams) ?? {};
  const page = Math.max(1, Number(sp.page) || 1);
  const data = await apiGet<Serialized<StorageUsagePageDto>>(`/operator/storage${page > 1 ? `?page=${page}` : ""}`);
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
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle className="text-base">By school, largest first ({data.total.toLocaleString()})</CardTitle>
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
                          <th className="py-2 text-right font-medium">≈ $/month</th>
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
                              <td className="py-2 text-right tabular-nums">{s.estimatedMonthlyUsd.toFixed(2)}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
                {pages > 1 && (
                  <div className="mt-3 flex items-center gap-3 text-sm">
                    {page > 1 && <Link href={`/operator/storage?page=${page - 1}`} className="hover:underline">← Previous</Link>}
                    <span className="text-muted-foreground">Page {page} of {pages}</span>
                    {page < pages && <Link href={`/operator/storage?page=${page + 1}`} className="hover:underline">Next →</Link>}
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
