import type { FinanceReportPageDto, Serialized } from "@sms/types";
import { MODULES, financeReport, inFinanceReadScope, schoolDateString } from "@sms/types";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { requireModule } from "@/lib/module-gate";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { dateTime, money, regionOf, shortDate } from "@/lib/format";

export const dynamic = "force-dynamic";

/**
 * ONE FINANCE REPORT (plan §12, stage 8d) — any of them: the catalogue in
 * @sms/types says its columns, how it is dated and what its figures mean. A
 * period (the school's calendar days, the end day included) or "as at now";
 * rows paged; a total per currency over EVERY matching row; and the same rows
 * as a spreadsheet.
 */
export default async function FinanceReportPage({
  params,
  searchParams,
}: {
  params: Promise<{ key: string }>;
  searchParams?: Promise<{ from?: string; to?: string; page?: string }>;
}) {
  const { key } = await params;
  const sp = (await searchParams) ?? {};
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.FEES);
  // The API answers 404 outside the finance read scope — so the page does not ask.
  if (!hasPermission(user.permissions, "fee.report.read") || !inFinanceReadScope(user.roles)) redirect("/fees");
  const def = financeReport(key);
  if (!def) notFound();
  const region = regionOf(user);
  // Default period: this month so far, by the SCHOOL's calendar.
  const today = schoolDateString(region.timezone);
  const day = /^\d{4}-\d{2}-\d{2}$/;
  const from = day.test(sp.from ?? "") ? sp.from! : `${today.slice(0, 8)}01`;
  const to = day.test(sp.to ?? "") ? sp.to! : today;
  const page = Math.max(1, Number(sp.page) || 1);
  const period = def.window === "period";
  const query = new URLSearchParams({ ...(period ? { from, to } : {}), page: String(page) });
  const data = await apiGet<Serialized<FinanceReportPageDto>>(`/fees/finance-reports/${def.key}?${query.toString()}`);
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const href = (pg: number) => `/fees/reports/${def.key}?${new URLSearchParams({ ...(period ? { from, to } : {}), ...(pg > 1 ? { page: String(pg) } : {}) }).toString()}`;
  const csvHref = `/api/sms/fees/finance-reports/${def.key}/export.csv${period ? `?${new URLSearchParams({ from, to }).toString()}` : ""}`;
  const cell = (row: Record<string, string | number | null>, col: (typeof def.columns)[number]) => {
    const v = row[col.key];
    if (v === null || v === undefined || v === "") return "—";
    if (col.kind === "money") return money(Number(v), String(row.currency ?? region.currency), region.locale);
    if (col.kind === "date") return shortDate(String(v), region);
    if (col.kind === "count") return Number(v).toLocaleString();
    return String(v).replace(/_/g, " ");
  };
  const numeric = (k: string) => k === "money" || k === "count";

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="fees" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <PageHeader title={<>{def.title}</>} subtitle={<>{def.description}</>} />
          <Link href="/fees/reports" className="text-sm text-muted-foreground hover:underline">← Finance reports</Link>
        </div>

        <Card>
          <CardContent className="flex flex-wrap items-end gap-3 pt-6">
            {period ? (
              <form className="flex flex-wrap items-end gap-3" method="get">
                <div className="space-y-1">
                  <Label htmlFor="fr-from">From</Label>
                  <Input id="fr-from" type="date" name="from" defaultValue={from} max={today} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="fr-to">To (included)</Label>
                  <Input id="fr-to" type="date" name="to" defaultValue={to} max={today} />
                </div>
                <Button type="submit" size="sm">Show</Button>
              </form>
            ) : (
              <p className="text-sm text-muted-foreground">As at {data ? dateTime(data.asAt, region) : "now"}.</p>
            )}
            <a href={csvHref} className="ml-auto text-sm text-primary hover:underline">Download as a spreadsheet (CSV)</a>
          </CardContent>
          <CardContent className="pt-0 text-xs text-muted-foreground">
            {def.datedBy && <p>Dated by {def.datedBy}, by the school&apos;s calendar.</p>}
            {def.notes.map((n) => <p key={n}>{n}</p>)}
          </CardContent>
        </Card>

        {!data ? (
          <p className="text-sm text-muted-foreground">The report could not be loaded — check the period, or try again in a moment.</p>
        ) : (
          <>
            {data.totals.length > 0 && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Totals</CardTitle>
                  <CardDescription>Over all {data.total.toLocaleString()} row{data.total === 1 ? "" : "s"}, per currency — never added across currencies.</CardDescription>
                </CardHeader>
                <CardContent className="p-0">
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[32rem] text-sm">
                      <thead className="border-b text-left text-xs text-muted-foreground">
                        <tr>
                          <th className="px-6 py-2 font-medium">Currency</th>
                          {def.totals.map((k) => (
                            <th key={k} className="py-2 pr-6 text-right font-medium">{def.columns.find((c) => c.key === k)?.label ?? k}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {data.totals.map((t) => (
                          <tr key={t.currency} className="border-b border-border last:border-0">
                            <td className="px-6 py-2 font-medium">{t.currency}</td>
                            {def.totals.map((k) => {
                              const col = def.columns.find((c) => c.key === k);
                              const v = t.values[k] ?? 0;
                              return (
                                <td key={k} className="whitespace-nowrap py-2 pr-6 text-right tabular-nums">
                                  {col?.kind === "money" ? money(v, t.currency, region.locale) : v.toLocaleString()}
                                </td>
                              );
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </CardContent>
              </Card>
            )}

            <Card>
              <CardContent className="p-0">
                {data.rows.length === 0 ? (
                  <p className="p-6 text-sm text-muted-foreground">{period ? "Nothing in this period." : "Nothing to report."}</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[48rem] text-sm">
                      <thead className="border-b text-left text-xs text-muted-foreground">
                        <tr>
                          {def.columns.map((c, i) => (
                            <th key={c.key} className={`py-2 font-medium ${i === 0 ? "px-6" : "pr-4"} ${numeric(c.kind) ? "text-right" : ""}`}>{c.label}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {data.rows.map((row, ri) => (
                          <tr key={ri} className="border-b border-border last:border-0">
                            {def.columns.map((c, i) => (
                              <td key={c.key} className={`py-2 ${i === 0 ? "px-6" : "pr-4"} ${numeric(c.kind) ? "whitespace-nowrap text-right tabular-nums" : ""}`}>{cell(row, c)}</td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </CardContent>
            </Card>

            {pages > 1 && (
              <div className="flex items-center gap-3 text-sm">
                {page > 1 && <Link href={href(page - 1)} className="hover:underline">← Previous</Link>}
                <span className="text-muted-foreground">Page {page} of {pages} · {data.total.toLocaleString()} rows</span>
                {page < pages && <Link href={href(page + 1)} className="hover:underline">Next →</Link>}
              </div>
            )}
          </>
        )}
      </div>
    </AppShell>
  );
}
