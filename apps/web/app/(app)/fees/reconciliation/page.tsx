import type { ReconCasePageDto, ReconSummaryDto, Serialized } from "@sms/types";
import { MODULES, RECON_CASE_TYPES, RECON_CASE_TYPE_LABELS, RECON_RESOLUTION_LABELS, inFinanceReadScope } from "@sms/types";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { requireModule } from "@/lib/module-gate";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { money, regionOf, shortDate } from "@/lib/format";

export const dynamic = "force-dynamic";

const VIEWS = ["open", "closed"] as const;
const ASSIGNEES = ["me", "none"] as const;

/**
 * RECONCILIATION (finance stage 7d): the cases — every settled charge the
 * ledger does not explain, and every card payment no settlement has covered —
 * by age, owner and money. The figures at the top are over EVERY open case and
 * no filter below narrows them; the queue is oldest first, because the oldest
 * has waited longest.
 */
export default async function ReconciliationPage({
  searchParams,
}: {
  searchParams?: Promise<{ view?: string; type?: string; assignee?: string; page?: string; year?: string }>;
}) {
  const sp = (await searchParams) ?? {};
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.FEES);
  // The API answers 404 outside the finance read scope — so the page does not ask.
  if (!hasPermission(user.permissions, "fee.reconcile.read") || !inFinanceReadScope(user.roles)) redirect("/fees");
  const region = regionOf(user);
  const view = (VIEWS as readonly string[]).includes(sp.view ?? "") ? (sp.view as (typeof VIEWS)[number]) : "open";
  const type = (RECON_CASE_TYPES as readonly string[]).includes(sp.type ?? "") ? sp.type : undefined;
  const assignee = (ASSIGNEES as readonly string[]).includes(sp.assignee ?? "") ? sp.assignee : undefined;
  const page = Math.max(1, Number(sp.page) || 1);
  // The closed record is read a year at a time; no year asked = the latest.
  const year = view === "closed" && /^\d{4}$/.test(sp.year ?? "") ? sp.year : undefined;
  const qs = (over: Record<string, string | undefined>) => {
    const q = new URLSearchParams();
    const all = { view, type, assignee, year, ...over };
    for (const [k, v] of Object.entries(all)) if (v && !(k === "view" && v === "open")) q.set(k, v);
    const s = q.toString();
    return `/fees/reconciliation${s ? `?${s}` : ""}`;
  };
  const listQs = new URLSearchParams({ view, page: String(page), ...(type ? { type } : {}), ...(assignee ? { assignee } : {}), ...(year ? { year } : {}) });
  const [summary, list] = await Promise.all([
    apiGet<Serialized<ReconSummaryDto>>("/fees/reconciliation/summary"),
    apiGet<Serialized<ReconCasePageDto>>(`/fees/reconciliation/cases?${listQs.toString()}`),
  ]);
  const pages = list ? Math.max(1, Math.ceil(list.total / list.pageSize)) : 1;
  const chip = (active: boolean) =>
    `rounded-md border px-3 py-1.5 text-sm ${active ? "border-primary bg-primary/10 font-medium" : "border-border text-muted-foreground hover:bg-muted"}`;

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="fees" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <PageHeader
            title={<>Reconciliation</>}
            subtitle={<>Every charge a provider settled that the books do not explain, and every card payment no settlement has covered — each with an owner until somebody closes it.</>}
          />
          <div className="flex gap-4">
            <Link href="/fees/settlements" className="text-sm text-muted-foreground hover:underline">Settlements →</Link>
            <Link href="/fees" className="text-sm text-muted-foreground hover:underline">← Fees</Link>
          </div>
        </div>

        {!summary ? (
          <p className="text-sm text-muted-foreground">The figures could not be loaded — try again in a moment.</p>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Card>
              <CardHeader className="pb-2"><CardDescription>Open cases</CardDescription><CardTitle className="text-2xl tabular-nums">{summary.open}</CardTitle></CardHeader>
              <CardContent className="text-xs text-muted-foreground">
                {summary.oldestOpenAt ? <>Oldest opened {shortDate(summary.oldestOpenAt, region)}</> : "Nothing waiting."}
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-2"><CardDescription>Nobody owns yet</CardDescription><CardTitle className={`text-2xl tabular-nums ${summary.unassigned ? "text-destructive" : ""}`}>{summary.unassigned}</CardTitle></CardHeader>
              <CardContent className="text-xs"><Link href={qs({ view: "open", assignee: "none", page: undefined })} className="text-muted-foreground hover:underline">Show them →</Link></CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-2"><CardDescription>Yours</CardDescription><CardTitle className="text-2xl tabular-nums">{summary.mine}</CardTitle></CardHeader>
              <CardContent className="text-xs"><Link href={qs({ view: "open", assignee: "me", page: undefined })} className="text-muted-foreground hover:underline">Show them →</Link></CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-2"><CardDescription>Closed in 30 days</CardDescription><CardTitle className="text-2xl tabular-nums">{summary.closedLast30}</CardTitle></CardHeader>
              <CardContent className="text-xs text-muted-foreground">
                {summary.writtenOffLast30} written off{summary.writeOffsPending ? ` · ${summary.writeOffsPending} write-off(s) awaiting approval` : ""}
              </CardContent>
            </Card>
          </div>
        )}

        {summary && summary.open > 0 && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">How long they have been open</CardTitle>
              <CardDescription>The money at issue in every open case, per currency — never added across currencies.</CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[28rem] text-sm">
                  <tbody>
                    {summary.ageing.map((b) => (
                      <tr key={b.bucket} className="border-b border-border last:border-0">
                        <td className="px-6 py-2">{b.label}</td>
                        <td className="py-2 pr-3 text-right tabular-nums">{b.count}</td>
                        <td className={`px-6 py-2 text-right tabular-nums ${b.bucket === "D90_PLUS" && b.count ? "text-destructive" : ""}`}>
                          {b.amounts.length === 0 ? "—" : b.amounts.map((a) => money(a.minor, a.currency, region.locale)).join(" · ")}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>
        )}

        <div className="space-y-3">
          <nav className="flex flex-wrap gap-2" aria-label="Cases">
            <Link href={qs({ view: "open", year: undefined, page: undefined })} className={chip(view === "open")}>Open</Link>
            <Link href={qs({ view: "closed", assignee: undefined, year: undefined, page: undefined })} className={chip(view === "closed")}>Closed</Link>
            <span className="mx-1 self-center text-muted-foreground">·</span>
            <Link href={qs({ type: undefined, page: undefined })} className={chip(!type)}>Every kind</Link>
            {RECON_CASE_TYPES.map((t) => (
              <Link key={t} href={qs({ type: t, page: undefined })} className={chip(type === t)}>
                {RECON_CASE_TYPE_LABELS[t]}
                {view === "open" && summary?.byType[t] ? <span className="ml-1 tabular-nums">({summary.byType[t]})</span> : null}
              </Link>
            ))}
            {assignee && (
              <Link href={qs({ assignee: undefined, page: undefined })} className="self-center text-xs text-muted-foreground hover:underline">
                {assignee === "me" ? "Yours only" : "Unowned only"} — show everyone&apos;s ×
              </Link>
            )}
          </nav>

          {view === "closed" && list?.year && (
            <div className="flex items-center gap-3 text-sm">
              {list.firstYear !== null && list.year > list.firstYear && (
                <Link href={qs({ year: String(list.year - 1), page: undefined })} className="hover:underline">← {list.year - 1}</Link>
              )}
              <span className="font-medium">Closed in {list.year}</span>
              {list.lastYear !== null && list.year < list.lastYear && (
                <Link href={qs({ year: String(list.year + 1), page: undefined })} className="hover:underline">{list.year + 1} →</Link>
              )}
            </div>
          )}

          <Card>
            <CardContent className="p-0">
              {!list ? (
                <p className="p-6 text-sm text-muted-foreground">The cases could not be loaded — try again in a moment.</p>
              ) : list.items.length === 0 ? (
                <p className="p-6 text-sm text-muted-foreground">
                  {view === "open" ? "No open cases match." : list.year ? `No cases matching this were closed in ${list.year}.` : "No case has been closed yet."}
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[48rem] text-sm">
                    <thead className="border-b text-left text-xs text-muted-foreground">
                      <tr>
                        <th className="px-6 py-2 font-medium">Case</th>
                        <th className="py-2 pr-3 font-medium">What</th>
                        <th className="py-2 pr-3 text-right font-medium">At issue</th>
                        <th className="py-2 pr-3 font-medium">Owner</th>
                        <th className="px-6 py-2 font-medium">{view === "open" ? "Open for" : "Closed"}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {list.items.map((c) => (
                        <tr key={c.id} className="border-b border-border align-top last:border-0">
                          <td className="whitespace-nowrap px-6 py-2.5">
                            <Link href={`/fees/reconciliation/cases/${c.id}`} className="font-mono hover:underline">{c.number}</Link>
                            {c.writeOffPending && <span className="block text-xs text-muted-foreground">write-off awaiting approval</span>}
                          </td>
                          <td className="py-2.5 pr-3">
                            {RECON_CASE_TYPE_LABELS[c.type as keyof typeof RECON_CASE_TYPE_LABELS] ?? c.type}
                            <span className="block text-xs text-muted-foreground">
                              {c.reference ?? "—"}
                              {c.invoiceReference ? ` · ${c.invoiceReference}` : ""}
                              {c.studentName ? ` · ${c.studentName}` : ""}
                            </span>
                          </td>
                          <td className="whitespace-nowrap py-2.5 pr-3 text-right tabular-nums">{money(c.differenceMinor, c.currency, region.locale)}</td>
                          <td className="py-2.5 pr-3">{c.assignedToName ?? <span className="text-muted-foreground">nobody</span>}</td>
                          <td className="whitespace-nowrap px-6 py-2.5">
                            {view === "open" ? (
                              <span className={c.ageDays > 30 ? "text-destructive" : ""}>{c.ageDays} day{c.ageDays === 1 ? "" : "s"}</span>
                            ) : (
                              <>
                                {c.resolvedAt ? shortDate(c.resolvedAt, region) : "—"}
                                <span className="block text-xs text-muted-foreground">
                                  {c.resolution ? (RECON_RESOLUTION_LABELS[c.resolution as keyof typeof RECON_RESOLUTION_LABELS] ?? c.resolution) : ""}
                                </span>
                              </>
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

          {list && pages > 1 && (
            <div className="flex items-center gap-3 text-sm">
              {page > 1 && <Link href={qs({ page: String(page - 1) })} className="hover:underline">← Previous</Link>}
              <span className="text-muted-foreground">Page {page} of {pages} · {list.total} case(s){view === "closed" && list.year ? ` closed in ${list.year}` : ""}</span>
              {page < pages && <Link href={qs({ page: String(page + 1) })} className="hover:underline">Next →</Link>}
            </div>
          )}
        </div>
      </div>
    </AppShell>
  );
}
