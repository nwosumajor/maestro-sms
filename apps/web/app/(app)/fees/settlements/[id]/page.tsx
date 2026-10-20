import type { SettlementDetailDto, Serialized } from "@sms/types";
import { MODULES, SETTLEMENT_MATCH_STATUSES, inFinanceReadScope } from "@sms/types";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { requireModule } from "@/lib/module-gate";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { money, regionOf, shortDate } from "@/lib/format";
import { SettlementRematchButton } from "@/components/fees/SettlementRematchButton";
import { SETTLEMENT_STATUS_LABEL } from "@/lib/settlement-labels";

export const dynamic = "force-dynamic";

/** ONE settlement: its totals, and every charge it covered with what it turned
 *  out to be — filtered by match status, paged. */
export default async function SettlementPage({ params, searchParams }: { params: { id: string }; searchParams?: Promise<{ status?: string; page?: string }> }) {
  const sp = (await searchParams) ?? {};
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.FEES);
  if (!hasPermission(user.permissions, "fee.reconcile.read") || !inFinanceReadScope(user.roles)) redirect("/fees");
  const region = regionOf(user);
  const status = sp.status && (SETTLEMENT_MATCH_STATUSES as readonly string[]).includes(sp.status) ? sp.status : undefined;
  const page = Math.max(1, Number(sp.page) || 1);
  const qs = new URLSearchParams({ page: String(page) });
  if (status) qs.set("status", status);
  const d = await apiGet<Serialized<SettlementDetailDto>>(`/fees/settlements/${params.id}?${qs.toString()}`);
  if (!d) notFound();
  const s = d.settlement;
  const m = (n: number) => money(n, s.currency);
  const pages = Math.max(1, Math.ceil(d.total / d.pageSize));
  const href = (st?: string, pg = 1) => `/fees/settlements/${s.id}?${new URLSearchParams({ ...(st ? { status: st } : {}), page: String(pg) }).toString()}`;
  const canRematch = hasPermission(user.permissions, "fee.reconcile.manage");

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="fees" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <PageHeader
            title={<>Settlement {s.providerSettlementId}</>}
            subtitle={<>{s.provider.toLowerCase().replace(/_/g, " ")} · settled {shortDate(s.settledOn, region)} · {m(s.grossMinor)} gross, {m(s.feeMinor)} fees, <strong>{m(s.netMinor)}</strong> to the bank</>}
          />
          <Link href="/fees/settlements" className="text-sm text-muted-foreground hover:underline">
            ← Settlements
          </Link>
        </div>

        <nav className="flex flex-wrap gap-2" aria-label="Match status">
          <Link href={href()} className={`rounded-md border px-3 py-1.5 text-sm ${!status ? "border-primary bg-primary/10 font-medium" : "border-border text-muted-foreground hover:bg-muted"}`}>
            All <span className="tabular-nums">({s.lineCount})</span>
          </Link>
          {SETTLEMENT_MATCH_STATUSES.filter((st) => s.matchCounts[st]).map((st) => (
            <Link key={st} href={href(st)} title={SETTLEMENT_STATUS_LABEL[st].meaning}
              className={`rounded-md border px-3 py-1.5 text-sm ${status === st ? "border-primary bg-primary/10 font-medium" : SETTLEMENT_STATUS_LABEL[st].problem ? "border-destructive/50 text-destructive" : "border-border text-muted-foreground hover:bg-muted"}`}>
              {SETTLEMENT_STATUS_LABEL[st].label} <span className="tabular-nums">({s.matchCounts[st]})</span>
            </Link>
          ))}
        </nav>

        {canRematch && Object.entries(s.matchCounts).some(([k, v]) => v > 0 && ["UNMATCHED", "NOT_POSTED", "AMOUNT_MISMATCH", "CURRENCY_MISMATCH"].includes(k)) && (
          <SettlementRematchButton settlementId={s.id} />
        )}

        <Card>
          <CardHeader>
            <CardTitle className="text-base">{status ? SETTLEMENT_STATUS_LABEL[status].label : "Every charge"}</CardTitle>
            <CardDescription>{status ? SETTLEMENT_STATUS_LABEL[status].meaning : "Each charge the provider settled, and what it turned out to be against the ledger."}</CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {d.lines.length === 0 ? (
              <p className="px-6 pb-6 text-sm text-muted-foreground">None.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[46rem] text-sm">
                  <thead className="border-b text-left text-xs text-muted-foreground">
                    <tr>
                      <th className="px-6 py-2 font-medium">Reference</th>
                      <th className="py-2 pr-3 text-right font-medium">Settled</th>
                      <th className="py-2 pr-3 text-right font-medium">Fee</th>
                      <th className="py-2 pr-3 font-medium">Turned out to be</th>
                      <th className="py-2 pr-3 font-medium">Payment</th>
                      <th className="px-6 py-2 font-medium">Case</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.lines.map((l) => (
                      <tr key={l.id} className="border-b border-border align-top last:border-0">
                        <td className="px-6 py-2.5 font-mono text-xs">{l.providerReference}</td>
                        <td className="whitespace-nowrap py-2.5 pr-3 text-right tabular-nums">{m(l.amountMinor)}</td>
                        <td className="whitespace-nowrap py-2.5 pr-3 text-right tabular-nums text-muted-foreground">{m(l.feeMinor)}</td>
                        <td className={`py-2.5 pr-3 ${SETTLEMENT_STATUS_LABEL[l.matchStatus]?.problem ? "text-destructive" : ""}`}>
                          {SETTLEMENT_STATUS_LABEL[l.matchStatus]?.label ?? l.matchStatus}
                          {l.differenceMinor !== null && (
                            <span className="block text-xs">we charged {m(l.expectedMinor ?? 0)} — {m(Math.abs(l.differenceMinor))} {l.differenceMinor > 0 ? "short" : "over"}</span>
                          )}
                        </td>
                        <td className="py-2.5 pr-3">
                          {l.paymentId ? (
                            <Link href={`/fees/payments/${l.paymentId}`} className="hover:underline">
                              {l.invoiceReference ?? "Open"}
                              {l.studentName && <span className="block text-xs text-muted-foreground">{l.studentName}</span>}
                            </Link>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-6 py-2.5">
                          {l.caseId ? (
                            <Link href={`/fees/reconciliation/cases/${l.caseId}`} className="font-mono text-xs hover:underline">
                              {l.caseNumber}
                              <span className="block font-sans text-muted-foreground">{l.caseStatus === "OPEN" || l.caseStatus === "ASSIGNED" ? "open" : "closed"}</span>
                            </Link>
                          ) : (
                            <span className="text-muted-foreground">—</span>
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

        {pages > 1 && (
          <div className="flex items-center gap-3 text-sm">
            {page > 1 && <Link href={href(status, page - 1)} className="hover:underline">← Previous</Link>}
            <span className="text-muted-foreground">Page {page} of {pages} · {d.total} line(s)</span>
            {page < pages && <Link href={href(status, page + 1)} className="hover:underline">Next →</Link>}
          </div>
        )}
      </div>
    </AppShell>
  );
}
