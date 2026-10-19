import type { CashierDayDto, Serialized } from "@sms/types";
import { MODULES, inFinanceReadScope, isIsoDay } from "@sms/types";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { requireModule } from "@/lib/module-gate";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { dateTime, money, regionOf, titleCase } from "@/lib/format";
import { PupilFinder } from "@/components/fees/PupilFinder";

export const dynamic = "force-dynamic";

/**
 * THE CASH DESK (finance stage 6c): take a payment, and count the till.
 *
 * The end of day is what one person KEYED at the desk on one SCHOOL day —
 * online payments a rail settled are not the desk's — per currency, method and
 * status: what has posted, what is waiting for a second signature, what was
 * rejected. Never a total across currencies. A cashier sees their own till; the
 * finance office can open anybody's.
 */
export default async function CashierPage({ searchParams }: { searchParams?: Promise<{ date?: string; recorderId?: string }> }) {
  const sp = (await searchParams) ?? {};
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.FEES);
  if (!hasPermission(user.permissions, "fee.read") || !inFinanceReadScope(user.roles)) redirect("/fees");
  const region = regionOf(user);
  const canTake = hasPermission(user.permissions, "fee.payment.record") || hasPermission(user.permissions, "fee.manage");

  // A mistyped day is said plainly and today is shown — the API's 400 reaches
  // this page as null, which read "try again in a moment" (it never helps) and
  // hid the date picker that is the way out.
  const badDate = sp.date && !isIsoDay(sp.date) ? sp.date : null;
  const qs = new URLSearchParams();
  if (sp.date && !badDate) qs.set("date", sp.date);
  if (sp.recorderId) qs.set("recorderId", sp.recorderId);
  const day = await apiGet<Serialized<CashierDayDto>>(`/fees/cashier/day?${qs.toString()}`);

  // Per currency, never across: what posted, what waits, what was handed back.
  const byCurrency = new Map<string, { posted: number; waiting: number; rejected: number; refunds: number }>();
  for (const t of day?.totals ?? []) {
    const c = byCurrency.get(t.currency) ?? { posted: 0, waiting: 0, rejected: 0, refunds: 0 };
    if (t.kind === "REFUND") c.refunds += t.status === "REJECTED" ? 0 : t.amountMinor;
    else if (t.status === "POSTED") c.posted += t.amountMinor;
    else if (t.status === "PENDING_APPROVAL") c.waiting += t.amountMinor;
    else c.rejected += t.amountMinor;
    byCurrency.set(t.currency, c);
  }

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="fees" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <PageHeader title={<>Cash desk</>} subtitle={<>Take a payment, and count the till at the end of the day.</>} />
          <Link href="/fees" className="text-sm text-muted-foreground hover:underline">
            ← Fees
          </Link>
        </div>

        {canTake && (
          <Card>
            <CardContent className="pt-6">
              <PupilFinder />
            </CardContent>
          </Card>
        )}

        {badDate && <p className="text-sm text-destructive">{badDate} is not a real day — showing today instead.</p>}

        {!day ? (
          <Alert variant="info">
            <AlertTitle>The day could not be loaded</AlertTitle>
            <AlertDescription>Try again in a moment.</AlertDescription>
          </Alert>
        ) : (
          <>
            <Card>
              <CardHeader>
                <CardTitle className="text-base">
                  End of day — {day.recorderName ?? "you"}, {day.date}
                </CardTitle>
                <CardDescription>
                  Payments keyed at this desk on the school&rsquo;s day ({day.timezone}), by when they were entered. Online
                  payments are not the desk&rsquo;s and are not counted here; desk payments are counted from the cash desk&rsquo;s
                  introduction onwards.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <form method="get" className="flex flex-wrap items-end gap-3">
                  <label className="space-y-1 text-sm">
                    <span className="block text-muted-foreground">Day</span>
                    <input type="date" name="date" defaultValue={day.date} className="h-9 rounded-md border border-input bg-background px-3 text-sm" />
                  </label>
                  {day.scope === "OFFICE" && (
                    <label className="space-y-1 text-sm">
                      <span className="block text-muted-foreground">Till</span>
                      <select name="recorderId" defaultValue={day.recorderId} className="h-9 rounded-md border border-input bg-background px-3 text-sm">
                        <option value={user.id}>Mine</option>
                        {day.recorders
                          .filter((r) => r.id !== user.id)
                          .map((r) => (
                            <option key={r.id} value={r.id}>
                              {r.name ?? "Staff"} — {r.count}
                            </option>
                          ))}
                      </select>
                    </label>
                  )}
                  <Button type="submit" variant="outline" size="sm">
                    Show
                  </Button>
                </form>

                {byCurrency.size === 0 ? (
                  <p className="text-sm text-muted-foreground">Nothing was keyed at this till on {day.date}.</p>
                ) : (
                  <div className="grid gap-3 sm:grid-cols-2">
                    {[...byCurrency].map(([currency, c]) => (
                      <div key={currency} className="rounded-md border border-border p-3 text-sm">
                        <div className="font-medium">{currency}</div>
                        <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1">
                          <dt className="text-muted-foreground">Posted</dt>
                          <dd className="text-right tabular-nums">{money(c.posted, currency, region.locale)}</dd>
                          <dt className="text-muted-foreground">Waiting for approval</dt>
                          <dd className="text-right tabular-nums">{money(c.waiting, currency, region.locale)}</dd>
                          <dt className="text-muted-foreground">Rejected</dt>
                          <dd className="text-right tabular-nums">{money(c.rejected, currency, region.locale)}</dd>
                          {c.refunds > 0 && (
                            <>
                              <dt className="text-muted-foreground">Refunds keyed</dt>
                              <dd className="text-right tabular-nums">{money(c.refunds, currency, region.locale)}</dd>
                            </>
                          )}
                        </dl>
                      </div>
                    ))}
                  </div>
                )}

                {day.totals.length > 0 && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b border-border text-left text-xs text-muted-foreground">
                          <th className="py-1.5 font-medium">Method</th>
                          <th className="py-1.5 font-medium">Type</th>
                          <th className="py-1.5 font-medium">Status</th>
                          <th className="py-1.5 text-right font-medium">Count</th>
                          <th className="py-1.5 text-right font-medium">Amount</th>
                        </tr>
                      </thead>
                      <tbody>
                        {day.totals.map((t) => (
                          <tr key={`${t.currency}-${t.method}-${t.kind}-${t.status}`} className="border-b border-border/60 last:border-0">
                            <td className="py-1.5">{titleCase(t.method)}</td>
                            <td className="py-1.5">{titleCase(t.kind)}</td>
                            <td className="py-1.5">{titleCase(t.status)}</td>
                            <td className="py-1.5 text-right tabular-nums">{t.count}</td>
                            <td className="py-1.5 text-right tabular-nums">{money(t.amountMinor, t.currency, region.locale)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">The day&rsquo;s payments</CardTitle>
                <CardDescription>
                  {day.payments.total === day.payments.shown
                    ? `${day.payments.total} keyed, newest first.`
                    : `Showing the newest ${day.payments.shown} of ${day.payments.total} — the totals above cover all of them.`}
                </CardDescription>
              </CardHeader>
              <CardContent className="p-0">
                {day.payments.items.length === 0 ? (
                  <p className="px-6 pb-6 text-sm text-muted-foreground">None.</p>
                ) : (
                  <ul className="divide-y divide-border">
                    {day.payments.items.map((x) => (
                      <li key={x.id} className="flex flex-wrap items-center justify-between gap-2 px-6 py-2.5 text-sm">
                        <div className="min-w-0">
                          <Link href={`/fees/payments/${x.id}`} className="font-medium hover:underline">
                            {money(x.amountMinor, x.currency, region.locale)}
                          </Link>{" "}
                          <span className="text-muted-foreground">
                            {titleCase(x.method)} · {x.studentName ?? "Pupil"} · {x.invoiceReference}
                            {x.reference ? ` · ref ${x.reference}` : ""}
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          {x.kind === "REFUND" && <Badge variant="outline">Refund</Badge>}
                          <Badge variant={x.status === "POSTED" ? "default" : x.status === "REJECTED" ? "destructive" : "secondary"}>
                            {titleCase(x.status)}
                          </Badge>
                          {x.receiptNumber && <span className="font-mono text-xs text-muted-foreground">{x.receiptNumber}</span>}
                          <span className="text-xs text-muted-foreground">{dateTime(x.recordedAt, region)}</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>
          </>
        )}
      </div>
    </AppShell>
  );
}
