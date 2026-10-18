import type { Serialized, StudentDiscountOptionsDto, StudentDiscountPageDto, StudentDiscountStatusValue } from "@sms/types";
import {
  MODULES,
  STUDENT_DISCOUNT_LABELS,
  STUDENT_DISCOUNT_STATUSES,
  STUDENT_DISCOUNT_STATUS_LABELS,
  describeDiscountTerms,
  inFinanceReadScope,
} from "@sms/types";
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
import { money, regionOf, shortDate } from "@/lib/format";
import { StudentDiscountActions, StudentDiscountRequestForm } from "@/components/fees/StudentDiscounts";

export const dynamic = "force-dynamic";

/**
 * Standing discounts (finance stage 3): a sibling, scholarship, staff-child or
 * general discount, or a waiver, agreed ONCE for a pupil and applied to every
 * bill a fee schedule generates for them in its period. Requested by
 * `fee.manage`, approved by a DIFFERENT fee approver under Approvals. Seen by
 * the finance read scope.
 */
export default async function FeeDiscountsPage({
  searchParams,
}: {
  searchParams?: Promise<{ status?: string; q?: string; page?: string }>;
}) {
  const sp = (await searchParams) ?? {};
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.FEES);
  // The API answers 404 outside the finance read scope — so the page does not ask.
  if (!hasPermission(user.permissions, "fee.read") || !inFinanceReadScope(user.roles)) redirect("/fees");
  const canRequest = hasPermission(user.permissions, "fee.manage");
  const region = regionOf(user);
  const status = (STUDENT_DISCOUNT_STATUSES as readonly string[]).includes(sp.status ?? "")
    ? (sp.status as StudentDiscountStatusValue)
    : undefined;
  const q = (sp.q ?? "").trim().slice(0, 100);
  const page = Number(sp.page) > 0 ? Number(sp.page) : 1;
  const qs = new URLSearchParams();
  if (status) qs.set("status", status);
  if (q) qs.set("q", q);
  if (page > 1) qs.set("page", String(page));

  const [list, options] = await Promise.all([
    apiGet<Serialized<StudentDiscountPageDto>>(`/fees/discounts${qs.size ? `?${qs}` : ""}`),
    canRequest ? apiGet<Serialized<StudentDiscountOptionsDto>>("/fees/discounts/options") : Promise.resolve(null),
  ]);
  const pages = list ? Math.max(1, Math.ceil(list.total / list.pageSize)) : 1;
  const href = (s: string | undefined, pg: number) => {
    const p = new URLSearchParams();
    if (s) p.set("status", s);
    if (q) p.set("q", q);
    if (pg > 1) p.set("page", String(pg));
    return `/fees/discounts${p.size ? `?${p}` : ""}`;
  };

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="fees" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <PageHeader
            title={<>Discounts</>}
            subtitle={<>Agree a pupil&apos;s discount once. A second fee approver approves it, and every bill a fee schedule raises for them in that period carries it.</>}
          />
          <span className="flex gap-4 text-sm">
            <Link href="/fees/schedules" className="text-muted-foreground hover:underline">Fee schedules</Link>
            <Link href="/fees" className="text-muted-foreground hover:underline">← Fees</Link>
          </span>
        </div>

        {canRequest && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Request a discount</CardTitle>
              <CardDescription>A sibling discount is checked for a shared guardian, a staff-child one for a guardian on the staff — the approver sees what was found.</CardDescription>
            </CardHeader>
            <CardContent>
              {options ? <StudentDiscountRequestForm options={options} /> : <LoadFailure what="the discount form" />}
            </CardContent>
          </Card>
        )}

        <Card>
          <CardHeader className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle className="text-base">Discounts{list ? ` (${list.total})` : ""}</CardTitle>
              <form className="flex gap-2" action="/fees/discounts">
                {status && <input type="hidden" name="status" value={status} />}
                <input name="q" defaultValue={q} placeholder="Pupil name" aria-label="Search by pupil name" className="h-8 w-44 rounded-md border bg-background px-2 text-sm" />
              </form>
            </div>
            {list && (
              <nav className="flex flex-wrap gap-3 text-sm" aria-label="Filter by status">
                <Link href={href(undefined, 1)} className={!status ? "font-semibold" : "text-muted-foreground hover:underline"}>All</Link>
                {STUDENT_DISCOUNT_STATUSES.map((s) => (
                  <Link key={s} href={href(s, 1)} className={status === s ? "font-semibold" : "text-muted-foreground hover:underline"}>
                    {STUDENT_DISCOUNT_STATUS_LABELS[s].split(" before")[0]} ({list.counts[s]})
                  </Link>
                ))}
              </nav>
            )}
          </CardHeader>
          <CardContent className="p-0">
            {list === null ? (
              <div className="p-4"><LoadFailure what="the discounts" /></div>
            ) : list.items.length === 0 ? (
              <p className="p-4 text-sm text-muted-foreground">{status || q ? "No discounts match." : "No standing discounts yet."}</p>
            ) : (
              // Six columns do not fit a phone: the TABLE scrolls, never the page.
              <div className="overflow-x-auto">
              <table className="w-full min-w-[44rem] text-sm">
                <thead className="border-b text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2 font-medium">Pupil</th>
                    <th className="px-4 py-2 font-medium">Discount</th>
                    <th className="px-4 py-2 font-medium">Period</th>
                    <th className="px-4 py-2 font-medium">Status</th>
                    <th className="px-4 py-2 text-right font-medium">Bills</th>
                    <th className="px-4 py-2" />
                  </tr>
                </thead>
                <tbody>
                  {list.items.map((d) => (
                    <tr key={d.id} className="border-b align-top last:border-0">
                      <td className="px-4 py-2 font-medium">{d.studentName}</td>
                      <td className="px-4 py-2">
                        <div>
                          {STUDENT_DISCOUNT_LABELS[d.discountType]}: {describeDiscountTerms(d, (m) => money(m, d.currency, region.locale))}
                          {d.categoryName ? ` · only ${d.categoryName}` : ""}
                        </div>
                        <div className="text-xs text-muted-foreground">{d.reason}</div>
                        {d.evidence && <div className="text-xs text-muted-foreground">Checked: {d.evidence}</div>}
                        <div className="text-xs text-muted-foreground">
                          Requested by {d.requestedByName ?? "—"} on {shortDate(d.createdAt, region)}
                          {d.approvedByName ? ` · approved by ${d.approvedByName}` : ""}
                          {d.endReason ? ` · ${d.endedByName ?? ""}: ${d.endReason}` : ""}
                        </div>
                      </td>
                      <td className="px-4 py-2">{d.termName ? `${d.termName}, ${d.sessionName}` : `Every term, ${d.sessionName}`}</td>
                      <td className="px-4 py-2">
                        <Badge variant={d.status === "ACTIVE" ? "default" : "secondary"}>{STUDENT_DISCOUNT_STATUS_LABELS[d.status]}</Badge>
                        {d.approvalState === "REVISION_REQUESTED" && (
                          <div className="mt-1 text-xs text-amber-600 dark:text-amber-400">Sent back — see the comment under Approvals</div>
                        )}
                        {d.status === "PENDING_APPROVAL" && d.approvalRequestId && d.approvalState !== "REVISION_REQUESTED" && (
                          <div className="mt-1 text-xs"><Link href="/workflows" className="hover:underline">In Approvals</Link></div>
                        )}
                      </td>
                      <td className="px-4 py-2 text-right tabular-nums">{d.appliedCount}</td>
                      <td className="px-4 py-2 text-right"><StudentDiscountActions discount={d} /></td>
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
      </div>
    </AppShell>
  );
}
