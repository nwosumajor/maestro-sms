import type { FeeQueryPageDto, Serialized } from "@sms/types";
import { FEE_QUERY_CATEGORY_LABELS, MODULES, inFinanceReadScope } from "@sms/types";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { requireModule } from "@/lib/module-gate";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { Card, CardContent } from "@/components/ui/card";
import { dateTime, regionOf } from "@/lib/format";

export const dynamic = "force-dynamic";

const STATUS: Record<string, string> = { OPEN: "Waiting on the school", ANSWERED: "Answered — waiting on the family", CLOSED: "Closed" };

/**
 * QUESTIONS ABOUT FEES (finance stage 8c). The office reads every family's,
 * open ones oldest first; a family reads their own, most recent first.
 */
export default async function FeeQueriesPage({ searchParams }: { searchParams?: Promise<{ view?: string; page?: string; year?: string }> }) {
  const sp = (await searchParams) ?? {};
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.FEES);
  if (!hasPermission(user.permissions, "fee.read")) redirect("/dashboard");
  const region = regionOf(user);
  const office = inFinanceReadScope(user.roles);
  const view = sp.view === "closed" ? "closed" : "open";
  const page = Math.max(1, Number(sp.page) || 1);
  // The office's closed record is read a year at a time; no year = the latest.
  const year = view === "closed" && /^\d{4}$/.test(sp.year ?? "") ? sp.year : undefined;
  const data = await apiGet<Serialized<FeeQueryPageDto>>(`/fees/queries?${new URLSearchParams({ view, page: String(page), ...(year ? { year } : {}) }).toString()}`);
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const href = (v: string, p = 1, y?: string | number) =>
    `/fees/queries?${new URLSearchParams({ ...(v === "closed" ? { view: v } : {}), ...(p > 1 ? { page: String(p) } : {}), ...(v === "closed" && y ? { year: String(y) } : {}) }).toString()}`;
  const chip = (on: boolean) => `rounded-md border px-3 py-1.5 text-sm ${on ? "border-primary bg-primary/10 font-medium" : "border-border text-muted-foreground hover:bg-muted"}`;

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="fees" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <PageHeader
            title={<>{office ? "Questions from families" : "Your questions about fees"}</>}
            subtitle={<>{office
              ? "Problems families have reported with a bill or a payment, oldest first — the oldest has waited longest."
              : "Problems you have reported to the finance office, and their answers. Report a new one from the bill it is about."}</>}
          />
          <Link href="/fees" className="text-sm text-muted-foreground hover:underline">← Fees</Link>
        </div>
        <nav className="flex flex-wrap items-center gap-2">
          <Link href={href("open")} className={chip(view === "open")}>Open</Link>
          <Link href={href("closed")} className={chip(view === "closed")}>Closed</Link>
          {office && data?.waitingOnSchool !== null && data?.waitingOnSchool !== undefined && (
            <span className={`ml-2 text-sm ${data.waitingOnSchool > 0 ? "text-destructive" : "text-muted-foreground"}`}>{data.waitingOnSchool} waiting on the school</span>
          )}
        </nav>
        {view === "closed" && data?.year && (
          <div className="flex items-center gap-3 text-sm">
            {data.firstYear !== null && data.year > data.firstYear && <Link href={href("closed", 1, data.year - 1)} className="hover:underline">← {data.year - 1}</Link>}
            <span className="font-medium">Closed in {data.year}</span>
            {data.lastYear !== null && data.year < data.lastYear && <Link href={href("closed", 1, data.year + 1)} className="hover:underline">{data.year + 1} →</Link>}
          </div>
        )}
        <Card>
          <CardContent className="p-0">
            {!data ? (
              <p className="p-6 text-sm text-muted-foreground">The questions could not be loaded — try again in a moment.</p>
            ) : data.items.length === 0 ? (
              <p className="p-6 text-sm text-muted-foreground">{view === "open" ? "No open questions." : "None closed yet."}</p>
            ) : (
              <ul className="divide-y divide-border">
                {data.items.map((q) => (
                  <li key={q.id} className="px-6 py-3">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <Link href={`/fees/queries/${q.id}`} className="font-medium hover:underline">
                        {q.number} · {FEE_QUERY_CATEGORY_LABELS[q.category as keyof typeof FEE_QUERY_CATEGORY_LABELS] ?? q.category}
                      </Link>
                      <span className={`text-xs ${q.status === "OPEN" && office ? "text-destructive" : "text-muted-foreground"}`}>{STATUS[q.status] ?? q.status}</span>
                    </div>
                    <p className="mt-0.5 line-clamp-2 text-sm text-muted-foreground">{q.preview}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {q.studentName}
                      {q.invoiceReference ? ` · ${q.invoiceReference}` : ""}
                      {office && q.raisedByName ? ` · from ${q.raisedByName}` : ""}
                      {` · ${q.messageCount} message${q.messageCount === 1 ? "" : "s"} · last ${dateTime(q.lastMessageAt, region)}`}
                      {office && q.assignedToName ? ` · ${q.assignedToName}` : ""}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
        {data && pages > 1 && (
          <div className="flex items-center gap-3 text-sm">
            {page > 1 && <Link href={href(view, page - 1, data.year ?? undefined)} className="hover:underline">← Previous</Link>}
            <span className="text-muted-foreground">Page {page} of {pages} · {data.total} question(s){view === "closed" && data.year ? ` closed in ${data.year}` : ""}</span>
            {page < pages && <Link href={href(view, page + 1, data.year ?? undefined)} className="hover:underline">Next →</Link>}
          </div>
        )}
      </div>
    </AppShell>
  );
}
