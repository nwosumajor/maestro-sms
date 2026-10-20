import type { SettlementPageDto, Serialized, UnsettledPaymentPageDto } from "@sms/types";
import { MODULES, SETTLEMENT_MATCH_STATUSES, inFinanceReadScope } from "@sms/types";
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
import { SettlementImportForm } from "@/components/fees/SettlementImportForm";
import { OpenUnsettledCaseButton } from "@/components/fees/OpenUnsettledCaseButton";
import { SETTLEMENT_STATUS_LABEL } from "@/lib/settlement-labels";

export const dynamic = "force-dynamic";

/**
 * SETTLEMENTS (finance stage 7c): what the providers actually paid into the
 * school's bank, and how every settled charge matched the ledger. A record —
 * newest settled first, paged — with the school's line counts by match status
 * above it, which no page or filter narrows.
 */
export default async function SettlementsPage({ searchParams }: { searchParams?: Promise<{ page?: string; upage?: string }> }) {
  const sp = (await searchParams) ?? {};
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.FEES);
  // The API answers 404 outside the finance read scope — so the page does not ask.
  if (!hasPermission(user.permissions, "fee.reconcile.read") || !inFinanceReadScope(user.roles)) redirect("/fees");
  const region = regionOf(user);
  const page = Math.max(1, Number(sp.page) || 1);
  const upage = Math.max(1, Number(sp.upage) || 1);
  const [data, unsettled] = await Promise.all([
    apiGet<Serialized<SettlementPageDto>>(`/fees/settlements?page=${page}`),
    // The other direction: card payments the provider has not been seen to settle.
    apiGet<Serialized<UnsettledPaymentPageDto>>(`/fees/settlements/unsettled?page=${upage}`),
  ]);
  const upages = unsettled ? Math.max(1, Math.ceil(unsettled.total / unsettled.pageSize)) : 1;
  const canImport = hasPermission(user.permissions, "fee.reconcile.manage");
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const problems = data ? SETTLEMENT_MATCH_STATUSES.filter((s) => SETTLEMENT_STATUS_LABEL[s].problem).reduce((n, s) => n + (data.lineCounts[s] ?? 0), 0) : 0;

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="fees" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <PageHeader title={<>Settlements</>} subtitle={<>What the payment providers actually paid into the school&apos;s bank, and how each charge matched what was recorded.</>} />
          <div className="flex gap-4">
            <Link href="/fees/reconciliation" className="text-sm text-muted-foreground hover:underline">
              Reconciliation cases →
            </Link>
            <Link href="/fees" className="text-sm text-muted-foreground hover:underline">
              ← Fees
            </Link>
          </div>
        </div>

        {data && (
          <div className="flex flex-wrap gap-2 text-sm">
            {SETTLEMENT_MATCH_STATUSES.map((s) => (
              <span key={s} title={SETTLEMENT_STATUS_LABEL[s].meaning} className={`rounded-md border px-2.5 py-1 ${SETTLEMENT_STATUS_LABEL[s].problem && data.lineCounts[s] ? "border-destructive/50 text-destructive" : "border-border text-muted-foreground"}`}>
                {SETTLEMENT_STATUS_LABEL[s].label} <span className="tabular-nums">{data.lineCounts[s] ?? 0}</span>
              </span>
            ))}
            {problems > 0 && (
              <span className="self-center text-xs text-muted-foreground">
                {problems} settled charge(s) need a look — each is a <Link href="/fees/reconciliation" className="underline">reconciliation case</Link>.
              </span>
            )}
          </div>
        )}

        {unsettled && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Card payments not yet settled</CardTitle>
              <CardDescription>
                {unsettled.active
                  ? <>Card payments from the last {unsettled.windowDays} days that the provider has not paid into the bank in any settlement, {unsettled.graceDays} days or more after they were taken. Oldest first.</>
                  : <>Checked once the provider&apos;s settlements are being pulled for this school — until then every card payment would look unsettled, which would say nothing.</>}
              </CardDescription>
            </CardHeader>
            {unsettled.active && (
              <CardContent className="p-0">
                {unsettled.items.length === 0 ? (
                  <p className="px-6 pb-6 text-sm text-muted-foreground">None — every card payment old enough has been seen in a settlement.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[36rem] text-sm">
                      <tbody>
                        {unsettled.items.map((u) => (
                          <tr key={u.paymentId} className="border-b border-border last:border-0">
                            <td className="whitespace-nowrap px-6 py-2">{shortDate(u.paidAt, region)}</td>
                            <td className="py-2 pr-3">
                              <Link href={`/fees/payments/${u.paymentId}`} className="hover:underline">{u.invoiceReference}</Link>
                              <span className="block text-xs text-muted-foreground">{u.studentName} · ref {u.reference ?? "—"}</span>
                            </td>
                            <td className="whitespace-nowrap py-2 pr-3 text-right tabular-nums">{money(u.amountMinor, u.currency)}</td>
                            <td className="whitespace-nowrap px-6 py-2 text-right">
                              {u.caseId ? (
                                <Link href={`/fees/reconciliation/cases/${u.caseId}`} className="font-mono text-xs hover:underline">{u.caseNumber}</Link>
                              ) : canImport ? (
                                <OpenUnsettledCaseButton paymentId={u.paymentId} />
                              ) : null}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {upages > 1 && (
                      <div className="flex items-center gap-3 px-6 py-2 text-xs">
                        {upage > 1 && <Link href={`/fees/settlements?upage=${upage - 1}`} className="hover:underline">← Older</Link>}
                        <span className="text-muted-foreground">Page {upage} of {upages} · {unsettled.total} not yet settled</span>
                        {upage < upages && <Link href={`/fees/settlements?upage=${upage + 1}`} className="hover:underline">Newer →</Link>}
                      </div>
                    )}
                  </div>
                )}
              </CardContent>
            )}
          </Card>
        )}

        {canImport && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Import a settlement file</CardTitle>
              <CardDescription>
                The provider&apos;s settlement report, in the platform&apos;s template: one row per charge settled. It changes no money —
                it records what the provider paid and compares it with the ledger.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <SettlementImportForm />
            </CardContent>
          </Card>
        )}

        <Card>
          <CardContent className="p-0">
            {!data ? (
              <p className="p-6 text-sm text-muted-foreground">The settlements could not be loaded — try again in a moment.</p>
            ) : data.items.length === 0 ? (
              <p className="p-6 text-sm text-muted-foreground">No settlements yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[44rem] text-sm">
                  <thead className="border-b text-left text-xs text-muted-foreground">
                    <tr>
                      <th className="px-6 py-2 font-medium">Settled</th>
                      <th className="py-2 pr-3 font-medium">Settlement</th>
                      <th className="py-2 pr-3 text-right font-medium">Gross</th>
                      <th className="py-2 pr-3 text-right font-medium">Fees</th>
                      <th className="py-2 pr-3 text-right font-medium">Net to the bank</th>
                      <th className="px-6 py-2 font-medium">Lines</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((s) => {
                      const bad = Object.entries(s.matchCounts).filter(([k]) => SETTLEMENT_STATUS_LABEL[k]?.problem).reduce((n, [, v]) => n + v, 0);
                      return (
                        <tr key={s.id} className="border-b border-border last:border-0">
                          <td className="whitespace-nowrap px-6 py-2.5">{shortDate(s.settledOn, region)}</td>
                          <td className="py-2.5 pr-3">
                            <Link href={`/fees/settlements/${s.id}`} className="font-mono hover:underline">{s.providerSettlementId}</Link>
                            <span className="block text-xs text-muted-foreground">{s.provider.toLowerCase().replace(/_/g, " ")} · {s.source}{s.importedByName ? ` · ${s.importedByName}` : ""}</span>
                          </td>
                          <td className="whitespace-nowrap py-2.5 pr-3 text-right tabular-nums">{money(s.grossMinor, s.currency)}</td>
                          <td className="whitespace-nowrap py-2.5 pr-3 text-right tabular-nums">{money(s.feeMinor, s.currency)}</td>
                          <td className="whitespace-nowrap py-2.5 pr-3 text-right tabular-nums">
                            {money(s.netMinor, s.currency)}
                            {s.totalsAgree === false && (
                              <span className="block text-xs text-destructive" title="The provider's own total matches neither the gross nor the net of the lines it sent.">
                                provider says {money(s.reportedTotalMinor ?? 0, s.currency)}
                              </span>
                            )}
                          </td>
                          <td className="px-6 py-2.5">
                            {s.lineCount}
                            {bad > 0 && <span className="ml-2 text-xs text-destructive">{bad} to look at</span>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>

        {data && pages > 1 && (
          <div className="flex items-center gap-3 text-sm">
            {page > 1 && <Link href={`/fees/settlements?page=${page - 1}`} className="hover:underline">← Newer</Link>}
            <span className="text-muted-foreground">Page {page} of {pages} · {data.total} settlements</span>
            {page < pages && <Link href={`/fees/settlements?page=${page + 1}`} className="hover:underline">Older →</Link>}
          </div>
        )}
      </div>
    </AppShell>
  );
}
