// =============================================================================
// Webhook inbox — every card-gateway delivery and what became of it (stage 4)
// =============================================================================
// A delivery whose processing threw used to be a log line; the gateway retried
// for a while and then gave up, and a parent's payment could sit unposted with
// nothing on any screen. Each delivery is now recorded with its outcome. This
// lists the ones needing a person — FAILED, or stuck mid-processing because the
// process died — oldest first, and replays one through the SAME dispatcher the
// webhook uses. Settlement is idempotent on the reference, so a replay never
// posts a payment twice. Cross-tenant: `fee.reconcile.run` only.
// =============================================================================

import type { GatewayEventPageDto, Serialized } from "@sms/types";
import { GATEWAY_EVENT_STATUSES } from "@sms/types";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { LoadFailure } from "@/components/ui/load-failure";
import { dateTime, regionOf } from "@/lib/format";
import { ReplayEventButton } from "@/components/operator/ReplayEventButton";

export const dynamic = "force-dynamic";

const FILTERS = ["ATTENTION", ...GATEWAY_EVENT_STATUSES] as const;
const LABEL: Record<(typeof FILTERS)[number], string> = {
  ATTENTION: "Needs attention",
  RECEIVED: "Received",
  PROCESSING: "Processing",
  PROCESSED: "Processed (30 days)",
  FAILED: "Failed",
};

export default async function GatewayEventsPage({ searchParams }: { searchParams: { status?: string; page?: string } }) {
  const session = await auth();
  const user = session!.user;
  if (!hasPermission(user.permissions, "fee.reconcile.run")) redirect("/operator");
  // The VIEWER's region from the session, never the runtime's default.
  const region = regionOf(user);
  const status = (FILTERS as readonly string[]).includes(searchParams.status ?? "") ? (searchParams.status as (typeof FILTERS)[number]) : "ATTENTION";
  const page = Math.max(1, Number(searchParams.page) || 1);
  const data = await apiGet<Serialized<GatewayEventPageDto>>(`/operator/gateway-events?status=${status}&page=${page}`);
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const href = (s: string, pg: number) => `/operator/gateway-events?status=${s}${pg > 1 ? `&page=${pg}` : ""}`;

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="operator" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <PageHeader
            title={<>Webhook inbox</>}
            subtitle={
              <>
                Every card-gateway delivery and what became of it. A failed or stuck one can be replayed through the same
                path the webhook takes; a payment already recorded is never recorded twice.
              </>
            }
          />
          <Link href="/operator" className={buttonVariants({ variant: "outline", size: "sm" })}>← Operator console</Link>
        </div>

        {data && (
          <div className="flex flex-wrap gap-3 text-sm">
            <span>{data.counts.failed} failed</span>
            <span className="text-muted-foreground">·</span>
            <span>{data.counts.stuck} stuck</span>
          </div>
        )}
        <nav className="flex flex-wrap gap-3 text-sm" aria-label="Filter by status">
          {FILTERS.map((f) => (
            <Link key={f} href={href(f, 1)} className={status === f ? "font-semibold" : "text-muted-foreground hover:underline"}>{LABEL[f]}</Link>
          ))}
        </nav>

        {!data ? (
          <LoadFailure what="the webhook inbox" />
        ) : data.items.length === 0 ? (
          <Alert variant="info">
            <AlertTitle>{status === "ATTENTION" ? "Nothing needs attention" : "No deliveries"}</AlertTitle>
            <AlertDescription>{status === "ATTENTION" ? "Every recorded delivery was processed." : "None with this status."}</AlertDescription>
          </Alert>
        ) : (
          <Card>
            <CardContent className="overflow-x-auto p-0">
              <table className="w-full min-w-[56rem] text-sm">
                <thead className="border-b text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2 font-medium">Received</th>
                    <th className="px-4 py-2 font-medium">Gateway · event</th>
                    <th className="px-4 py-2 font-medium">School</th>
                    <th className="px-4 py-2 font-medium">Reference</th>
                    <th className="px-4 py-2 font-medium">Outcome</th>
                    <th className="px-4 py-2 text-right font-medium">Deliveries</th>
                    <th className="px-4 py-2" />
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((e) => (
                    <tr key={e.id} className="border-b align-top last:border-0">
                      <td className="whitespace-nowrap px-4 py-2 text-muted-foreground">{dateTime(e.receivedAt, region)}</td>
                      <td className="px-4 py-2"><span className="font-medium">{e.gateway}</span> <code className="text-xs">{e.eventType}</code></td>
                      <td className="px-4 py-2">{e.schoolName ?? <span className="text-muted-foreground">unresolved</span>}</td>
                      <td className="px-4 py-2 font-mono text-xs">{e.reference ?? "—"}</td>
                      <td className="px-4 py-2">
                        {e.status === null ? (
                          <Badge variant="outline">Evidence only</Badge>
                        ) : e.stuck ? (
                          <Badge variant="destructive">Stuck</Badge>
                        ) : (
                          <Badge variant={e.status === "FAILED" ? "destructive" : e.status === "PROCESSED" ? "default" : "secondary"}>{LABEL[e.status]}</Badge>
                        )}
                        {e.failureReason && <div className="mt-1 max-w-[22rem] text-xs text-muted-foreground">{e.failureReason}</div>}
                      </td>
                      <td className="px-4 py-2 text-right tabular-nums">{e.attemptCount}</td>
                      <td className="px-4 py-2 text-right">
                        {(e.status === "FAILED" || e.stuck) && <ReplayEventButton id={e.id} />}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </CardContent>
          </Card>
        )}
        {data && pages > 1 && (
          <nav className="flex items-center justify-between text-sm" aria-label="Pages">
            {page > 1 ? <Link href={href(status, page - 1)} className="hover:underline">← Older</Link> : <span />}
            <span className="text-muted-foreground">Page {page} of {pages} · {data.total} matching</span>
            {page < pages ? <Link href={href(status, page + 1)} className="hover:underline">Newer →</Link> : <span />}
          </nav>
        )}
      </div>
    </AppShell>
  );
}
