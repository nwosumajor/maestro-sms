import Link from "next/link";
import { redirect } from "next/navigation";
import {
  OFFLINE_SYNC_REPORT_DAYS,
  OFFLINE_SYNC_STUCK_MINUTES,
  OFFLINE_SYNC_VIEWS,
  type OfflineSyncReportDto,
  type OfflineSyncView,
  type Serialized,
} from "@sms/types";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { formattersFor, regionOf } from "@/lib/format";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { LoadFailure } from "@/components/ui/load-failure";

export const dynamic = "force-dynamic";

type Report = Serialized<OfflineSyncReportDto>;
type Search = { view?: string; userId?: string; page?: string };

const VIEW_LABELS: Record<OfflineSyncView, string> = {
  all: "Everything sent",
  refused: "Refused",
  processing: "Still processing",
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Minutes as a person reads a delay: "4 min", "3 h 10 min", "2 days". */
function delay(min: number | null): string {
  if (min == null) return "—";
  if (min < 2) return "on time";
  if (min < 60) return `${min} min late`;
  if (min < 48 * 60) return `${Math.floor(min / 60)} h ${min % 60} min late`;
  return `${Math.round(min / 1440)} days late`;
}

export default async function OfflineSyncPage({ searchParams }: { searchParams: Search }) {
  const session = await auth();
  const user = session!.user;
  if (!hasPermission(user.permissions, "offline.sync.read")) redirect("/dashboard");
  const f = formattersFor(regionOf(user));

  const view: OfflineSyncView = (OFFLINE_SYNC_VIEWS as readonly string[]).includes(searchParams.view ?? "")
    ? (searchParams.view as OfflineSyncView)
    : "all";
  const userId = UUID.test(searchParams.userId ?? "") ? searchParams.userId : undefined;
  const page = Math.max(1, Math.min(10_000, Number.parseInt(searchParams.page ?? "1", 10) || 1));

  const qs = new URLSearchParams({ view, page: String(page) });
  if (userId) qs.set("userId", userId);
  const report = await apiGet<Report>(`/admin/offline-sync?${qs}`);

  const href = (next: { view?: OfflineSyncView; userId?: string | null; page?: number }) => {
    const p = new URLSearchParams();
    const v = next.view ?? view;
    if (v !== "all") p.set("view", v);
    const u = next.userId === undefined ? userId : next.userId;
    if (u) p.set("userId", u);
    const pg = next.page ?? 1;
    if (pg > 1) p.set("page", String(pg));
    const s = p.toString();
    return `/admin/offline-sync${s ? `?${s}` : ""}`;
  };

  const person = report && userId ? report.people.find((x) => x.userId === userId) : undefined;
  const pages = report ? Math.max(1, Math.ceil(report.total / report.pageSize)) : 1;

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="admin" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex items-center justify-between gap-4">
          <PageHeader
            title={<>Offline sync</>}
            subtitle={
              <>
                What staff devices sent from their offline queue in the last {OFFLINE_SYNC_REPORT_DAYS} days, and what the
                server did with it.
              </>
            }
          />
          <Link href="/admin" className="shrink-0 text-sm text-muted-foreground hover:underline">
            ← Admin
          </Link>
        </div>

        <Alert>
          <AlertTitle>Work still waiting on a device is not listed here</AlertTitle>
          <AlertDescription>
            Until a device reconnects, its work exists only on that device, and the school cannot see it. Each person can
            check their own queue on <Link href="/sync" className="underline">Sync</Link> on their device. This page shows
            everything that has <strong>arrived</strong>. Use <strong>Refused</strong> to find work that was sent but not
            saved, then ask that person to look at their Sync page.
          </AlertDescription>
        </Alert>

        {report === null ? (
          <LoadFailure what="The offline-sync report">Reload the page; if it persists, check the service status.</LoadFailure>
        ) : (
          <>
            <div className="grid gap-4 sm:grid-cols-5">
              {[
                { label: "Sent from offline", value: report.summary.sent },
                { label: "Saved", value: report.summary.accepted },
                { label: "Refused", value: report.summary.refused, tone: report.summary.refused > 0 ? "text-destructive" : "" },
                { label: `Stuck (> ${OFFLINE_SYNC_STUCK_MINUTES} min)`, value: report.summary.stuck, tone: report.summary.stuck > 0 ? "text-destructive" : "" },
                { label: "People", value: report.summary.people },
              ].map((c) => (
                <Card key={c.label}>
                  <CardHeader className="pb-2">
                    <CardDescription>{c.label}</CardDescription>
                    <CardTitle className={`text-2xl tabular-nums ${c.tone ?? ""}`}>{c.value}</CardTitle>
                  </CardHeader>
                </Card>
              ))}
            </div>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">
                  {VIEW_LABELS[view]}
                  {userId && <> · {person?.userName ?? "one person"}</>}
                </CardTitle>
                <CardDescription>
                  {report.total} item{report.total === 1 ? "" : "s"}
                  {report.total > report.pageSize && <> · page {report.page} of {pages}</>}. Newest first.
                </CardDescription>
                <div className="flex flex-wrap gap-2 pt-2 text-sm">
                  {OFFLINE_SYNC_VIEWS.map((v) => (
                    <Link
                      key={v}
                      href={href({ view: v })}
                      aria-current={v === view ? "page" : undefined}
                      className={`rounded-full border px-3 py-1 ${v === view ? "border-primary bg-primary/10 text-primary" : "text-muted-foreground hover:bg-muted"}`}
                    >
                      {VIEW_LABELS[v]}
                      {v === "refused" && report.summary.refused > 0 && <> ({report.summary.refused})</>}
                    </Link>
                  ))}
                  {userId && (
                    <Link href={href({ userId: null })} className="rounded-full border px-3 py-1 text-muted-foreground hover:bg-muted">
                      Everyone ✕
                    </Link>
                  )}
                </div>
              </CardHeader>
              <CardContent>
                {report.rows.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    {view === "refused"
                      ? "Nothing sent from offline was refused in this period."
                      : view === "processing"
                        ? "Nothing is still processing."
                        : "No device has sent offline work in this period."}
                  </p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead className="text-left text-xs text-muted-foreground">
                        <tr className="border-b">
                          <th className="py-2 pr-3 font-medium">Who</th>
                          <th className="py-2 pr-3 font-medium">What</th>
                          <th className="py-2 pr-3 font-medium">Done on device</th>
                          <th className="py-2 pr-3 font-medium">Arrived</th>
                          <th className="py-2 font-medium">Outcome</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.rows.map((r) => (
                          <tr key={r.id} className="border-b align-top last:border-0">
                            <td className="py-2 pr-3">
                              <Link href={href({ userId: r.userId })} className="hover:underline">
                                {r.userName ?? "Former account"}
                              </Link>
                            </td>
                            <td className="py-2 pr-3">
                              <div>{r.kind}</div>
                              {r.label && r.label !== r.kind && <div className="text-xs text-muted-foreground">{r.label}</div>}
                            </td>
                            <td className="py-2 pr-3 whitespace-nowrap">{r.recordedAt ? f.dateTime(r.recordedAt) : "—"}</td>
                            <td className="py-2 pr-3 whitespace-nowrap">
                              {f.dateTime(r.arrivedAt)}
                              <div className="text-xs text-muted-foreground">{delay(r.delayMinutes)}</div>
                            </td>
                            <td className="py-2">
                              {r.outcome === "ACCEPTED" && <Badge>Saved</Badge>}
                              {r.outcome === "PROCESSING" && <Badge variant="outline">Processing</Badge>}
                              {r.outcome === "REFUSED" && (
                                <>
                                  <Badge variant="destructive">Refused</Badge>
                                  {r.reason && <div className="mt-1 max-w-sm text-xs text-muted-foreground">{r.reason}</div>}
                                </>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                {pages > 1 && (
                  <div className="flex items-center justify-between pt-4 text-sm">
                    {page > 1 ? <Link href={href({ page: page - 1 })} className="hover:underline">← Newer</Link> : <span />}
                    <span className="text-muted-foreground">Page {page} of {pages}</span>
                    {page < pages ? <Link href={href({ page: page + 1 })} className="hover:underline">Older →</Link> : <span />}
                  </div>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">Who sent offline work</CardTitle>
                <CardDescription>
                  Each person&apos;s most recent offline send in the last {OFFLINE_SYNC_REPORT_DAYS} days. Someone missing here
                  has sent nothing from offline in that time. That does not mean their device has nothing waiting.
                  {report.peopleTruncated && <> Showing the {report.people.length} most recent of {report.summary.people}.</>}
                </CardDescription>
              </CardHeader>
              <CardContent>
                {report.people.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Nobody has sent offline work in this period.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead className="text-left text-xs text-muted-foreground">
                        <tr className="border-b">
                          <th className="py-2 pr-3 font-medium">Person</th>
                          <th className="py-2 pr-3 font-medium">Last sent</th>
                          <th className="py-2 pr-3 font-medium text-right">Sent</th>
                          <th className="py-2 font-medium text-right">Refused</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.people.map((x) => (
                          <tr key={x.userId} className="border-b last:border-0">
                            <td className="py-2 pr-3">
                              <Link href={href({ userId: x.userId, view: "all" })} className="hover:underline">
                                {x.userName ?? "Former account"}
                              </Link>
                            </td>
                            <td className="py-2 pr-3 whitespace-nowrap">{f.dateTime(x.lastSentAt)}</td>
                            <td className="py-2 pr-3 text-right tabular-nums">{x.sent}</td>
                            <td className={`py-2 text-right tabular-nums ${x.refused > 0 ? "text-destructive" : ""}`}>
                              {x.refused > 0 ? (
                                <Link href={href({ userId: x.userId, view: "refused" })} className="hover:underline">
                                  {x.refused}
                                </Link>
                              ) : (
                                0
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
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
