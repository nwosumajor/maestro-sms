import type { DocumentNumberingDto, FeeCategoryDto, FeeSchedulePageDto, FeeScheduleOptionsDto, FeeScheduleStatusValue, Serialized } from "@sms/types";
import { FEE_SCHEDULE_STATUSES, FEE_SCHEDULE_STATUS_LABELS, MODULES, inFinanceReadScope } from "@sms/types";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { requireModule } from "@/lib/module-gate";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { LoadFailure } from "@/components/ui/load-failure";
import { regionOf, shortDate } from "@/lib/format";
import { FeeCategoriesCard, FeeScheduleCreateForm, InvoiceNumberingCard } from "@/components/fees/FeeScheduleSetup";

export const dynamic = "force-dynamic";

/**
 * Fee schedules (finance stage 2): what a term costs and who pays which part,
 * approved by a second person and then GENERATED into one bill per pupil.
 * Seen by the finance read scope; written by `fee.schedule.write`.
 */
export default async function FeeSchedulesPage({
  searchParams,
}: {
  searchParams?: Promise<{ status?: string; page?: string }>;
}) {
  const sp = (await searchParams) ?? {};
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.FEES);
  // The API answers 404 outside the finance read scope (a parent holds fee.read
  // for their own bills, not the price list) — so the page does not ask.
  if (!hasPermission(user.permissions, "fee.read") || !inFinanceReadScope(user.roles)) redirect("/fees");
  const canWrite = hasPermission(user.permissions, "fee.schedule.write");
  const region = regionOf(user);
  const status = (FEE_SCHEDULE_STATUSES as readonly string[]).includes(sp.status ?? "") ? (sp.status as FeeScheduleStatusValue) : undefined;
  const page = Number(sp.page) > 0 ? Number(sp.page) : 1;
  const qs = new URLSearchParams();
  if (status) qs.set("status", status);
  if (page > 1) qs.set("page", String(page));

  const [list, categories, numbering, options] = await Promise.all([
    apiGet<Serialized<FeeSchedulePageDto>>(`/fees/schedules${qs.size ? `?${qs}` : ""}`),
    apiGet<FeeCategoryDto[]>("/fees/categories"),
    apiGet<DocumentNumberingDto>("/fees/numbering"),
    canWrite ? apiGet<Serialized<FeeScheduleOptionsDto>>("/fees/schedules/options") : Promise.resolve(null),
  ]);
  const pages = list ? Math.max(1, Math.ceil(list.total / list.pageSize)) : 1;
  const href = (s: string | undefined, pg: number) => {
    const q = new URLSearchParams();
    if (s) q.set("status", s);
    if (pg > 1) q.set("page", String(pg));
    return `/fees/schedules${q.size ? `?${q}` : ""}`;
  };

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="fees" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <PageHeader
            title={<>Fee schedules</>}
            subtitle={<>State what a term costs once. A second fee approver approves it, and publishing it raises one invoice per eligible pupil.</>}
          />
          <Link href="/fees" className="text-sm text-muted-foreground hover:underline">← Fees</Link>
        </div>

        {canWrite && options && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">New schedule</CardTitle>
              <CardDescription>Starts as a draft. Add its items and who pays each, preview it, then submit it for approval.</CardDescription>
            </CardHeader>
            <CardContent>
              {options.categories.length === 0 ? (
                <p className="text-sm text-muted-foreground">Add a fee category below first — every item on a schedule is filed under one.</p>
              ) : (
                <FeeScheduleCreateForm options={options} />
              )}
            </CardContent>
          </Card>
        )}

        <Card>
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-base">Schedules{list ? ` (${list.total})` : ""}</CardTitle>
            <nav className="flex flex-wrap gap-2 text-sm" aria-label="Filter by status">
              <Link href={href(undefined, 1)} className={!status ? "font-semibold" : "text-muted-foreground hover:underline"}>All</Link>
              {FEE_SCHEDULE_STATUSES.map((s) => (
                <Link key={s} href={href(s, 1)} className={status === s ? "font-semibold" : "text-muted-foreground hover:underline"}>
                  {FEE_SCHEDULE_STATUS_LABELS[s].split(" —")[0].split(" (")[0]}
                </Link>
              ))}
            </nav>
          </CardHeader>
          <CardContent className="p-0">
            {list === null ? (
              <div className="p-4"><LoadFailure what="the fee schedules" /></div>
            ) : list.items.length === 0 ? (
              <p className="p-4 text-sm text-muted-foreground">{status ? "No schedules with this status." : "No fee schedules yet."}</p>
            ) : (
              // Five columns do not fit a phone: the TABLE scrolls, never the page.
              <div className="overflow-x-auto">
              <table className="w-full min-w-[40rem] text-sm">
                <thead className="border-b text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2 font-medium">Schedule</th>
                    <th className="px-4 py-2 font-medium">For</th>
                    <th className="px-4 py-2 font-medium">Due</th>
                    <th className="px-4 py-2 font-medium">Status</th>
                    <th className="px-4 py-2 text-right font-medium">Bills raised</th>
                  </tr>
                </thead>
                <tbody>
                  {list.items.map((s) => (
                    <tr key={s.id} className="border-b last:border-0">
                      <td className="px-4 py-2">
                        <Link href={`/fees/schedules/${s.id}`} className="font-medium hover:underline">{s.name}</Link>
                        <span className="ml-2 text-xs text-muted-foreground">v{s.version} · {s.itemCount} item(s) · {s.currency}</span>
                      </td>
                      <td className="px-4 py-2">{s.termName ? `${s.termName}, ${s.sessionName}` : s.sessionName}</td>
                      <td className="px-4 py-2">{shortDate(s.dueDate, region)}</td>
                      <td className="px-4 py-2"><Badge variant={s.status === "PUBLISHED" ? "default" : "secondary"}>{FEE_SCHEDULE_STATUS_LABELS[s.status]}</Badge></td>
                      <td className="px-4 py-2 text-right tabular-nums">{s.invoiceCount}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            )}
          </CardContent>
        </Card>
        {list && pages > 1 && (
          <nav className="flex items-center justify-between text-sm" aria-label="Pages">
            {page > 1 ? <Link href={href(status, page - 1)} className="hover:underline">← Newer</Link> : <span />}
            <span className="text-muted-foreground">Page {page} of {pages}</span>
            {page < pages ? <Link href={href(status, page + 1)} className="hover:underline">Older →</Link> : <span />}
          </nav>
        )}

        <div className="grid gap-6 lg:grid-cols-2">
          {categories && <FeeCategoriesCard initial={categories} canWrite={canWrite} />}
          {numbering && <InvoiceNumberingCard initial={numbering} canWrite={canWrite} />}
        </div>
      </div>
    </AppShell>
  );
}
