// =============================================================================
// Revenue & cost — what each school pays beside what it costs to serve
// =============================================================================
// Income was on three screens (subscriptions, the take-rate, message-credit
// sales) and cost on none. This puts them side by side, per school, so the
// owner who sets the prices can see which schools — and how many — cost more
// than they bring in.
//
// The figures are NOT computed here. A nightly job rolls each month up into one
// small row per school; this page reads at most twelve months of those rows, so
// it opens as quickly in year ten as in year one. It therefore says when it was
// last calculated, and offers a button to recalculate.
//
// NO EXCHANGE RATE: margin is worked out in the platform's own currency only.
// Income taken in another currency is shown apart, in that currency.
// =============================================================================

import {
  FINANCE_SORTS,
  FINANCE_WINDOWS,
  formatMoney,
  type FinanceSort,
  type PlatformFinanceDto,
  type Serialized,
} from "@sms/types";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { dateTime, monthLabel, regionOf } from "@/lib/format";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { SweepButton } from "@/components/maintenance/SweepButton";
import { formatBytes } from "@/components/storage/StorageBreakdown";
import { CostRatesForm } from "@/components/operator/CostRatesForm";

export const dynamic = "force-dynamic";

const SORT_LABELS: Record<FinanceSort, string> = {
  margin_asc: "Lowest margin first",
  margin_desc: "Highest margin first",
  cost_desc: "Most costly first",
  income_desc: "Highest income first",
  name: "By name",
};
const WINDOW_LABELS: Record<number, string> = { 1: "This month", 3: "3 months", 6: "6 months", 12: "12 months" };

export default async function OperatorFinancePage({
  searchParams,
}: {
  searchParams?: Promise<{ window?: string; q?: string; page?: string; sort?: string }>;
}) {
  const session = await auth();
  const user = session!.user;
  // Redirect, not a hidden link: a typed URL should land somewhere useful.
  if (!hasPermission(user.permissions, "platform.pricing.manage")) redirect("/operator");
  const region = regionOf(user);

  const sp = (await searchParams) ?? {};
  const window = (FINANCE_WINDOWS as readonly number[]).includes(Number(sp.window)) ? Number(sp.window) : 12;
  const sort: FinanceSort = (FINANCE_SORTS as readonly string[]).includes(sp.sort ?? "") ? (sp.sort as FinanceSort) : "margin_asc";
  const q = (sp.q ?? "").trim().slice(0, 100);
  const page = Math.max(1, Number(sp.page) || 1);
  /** This page's URL with some of its filters changed; defaults are left out. */
  const href = (over: { window?: number; sort?: FinanceSort; q?: string; page?: number }) => {
    const next = { window, sort, q, page: 1, ...over };
    const u = new URLSearchParams();
    if (next.window !== 12) u.set("window", String(next.window));
    if (next.sort !== "margin_asc") u.set("sort", next.sort);
    if (next.q) u.set("q", next.q);
    if (next.page > 1) u.set("page", String(next.page));
    const s = u.toString();
    return `/operator/finance${s ? `?${s}` : ""}`;
  };

  const data = await apiGet<Serialized<PlatformFinanceDto>>(
    `/operator/finance?${new URLSearchParams({ window: String(window), sort, page: String(page), ...(q ? { q } : {}) }).toString()}`,
  );
  const cur = data?.homeCurrency ?? "";
  const m = (minor: number) => formatMoney(minor, cur);
  /** A per-unit figure, or a dash where there was nothing to divide by. */
  const unit = (minor: number | null) => (minor === null ? "—" : m(minor));
  const pct = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : "—");
  const pages = data ? Math.max(1, Math.ceil(data.schools.total / data.schools.pageSize)) : 1;
  const ratesUnset = data?.rates.updatedAt === null;
  const t = data?.totals;

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="operatorfinance" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <PageHeader
            title={<>Revenue &amp; cost</>}
            subtitle={
              <>
                What each school pays you beside what it costs you to serve: subscriptions, your cut of online fee
                payments and message-credit sales, against gateway fees, messages, storage, hosting and agent
                commissions.
              </>
            }
          />
          <Link href="/operator" className={buttonVariants({ variant: "outline", size: "sm" })}>
            ← Operator console
          </Link>
        </div>

        {!data ? (
          // NULL is "could not ask", never "no income and no cost".
          <Alert variant="destructive">
            <AlertTitle>The figures could not be loaded</AlertTitle>
            <AlertDescription>This is not a report of zero income or zero cost. Reload to try again.</AlertDescription>
          </Alert>
        ) : (
          <>
            {/* Period, and how fresh the figures are. */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                {FINANCE_WINDOWS.map((w) => (
                  <Link
                    key={w}
                    href={href({ window: w })}
                    scroll={false}
                    aria-current={w === window ? "true" : undefined}
                    className={buttonVariants({ variant: w === window ? "default" : "outline", size: "sm" })}
                  >
                    {WINDOW_LABELS[w]}
                  </Link>
                ))}
              </div>
              <p className="text-sm text-muted-foreground">
                {data.computedAt === null
                  ? "Not yet calculated."
                  : `Calculated ${dateTime(data.computedAt, region)} · recalculated every night; the running month is to date.`}
              </p>
            </div>

            <SweepButton
              path="operator/finance/rollup/run"
              label="Recalculate now"
              help="Recounts the running month, and any month not yet closed, from the payment and message records. Reports only; moves no money."
            />

            {data.computedAt === null && (
              <Alert>
                <AlertTitle>Nothing has been calculated yet</AlertTitle>
                <AlertDescription>
                  The figures below are empty because the nightly calculation has not run, not because nothing was
                  earned or spent. Press <strong>Recalculate now</strong> to fill in the last twelve months.
                </AlertDescription>
              </Alert>
            )}
            {data.computedAt !== null && data.monthsComputed < data.window && (
              <Alert>
                <AlertTitle>
                  Only {data.monthsComputed} of {data.window} months are calculated
                </AlertTitle>
                <AlertDescription>
                  The totals below cover fewer months than the period selected. Press <strong>Recalculate now</strong>{" "}
                  to fill in the rest.
                </AlertDescription>
              </Alert>
            )}
            {ratesUnset && (
              <Alert>
                <AlertTitle>No costs have been entered</AlertTitle>
                <AlertDescription>
                  Every cost below is zero, so the margin shown is simply your income. Enter your supplier prices under{" "}
                  <a href="#costs" className="underline">What it costs you</a>, then recalculate.
                </AlertDescription>
              </Alert>
            )}

            {/* Headline figures, home currency. */}
            <div className="grid gap-4 sm:grid-cols-2">
              <Card>
                <CardHeader className="pb-2">
                  <CardDescription>Income ({cur})</CardDescription>
                  <CardTitle className="tnum whitespace-nowrap text-xl sm:text-2xl">{m(t!.incomeMinor)}</CardTitle>
                  <p className="text-xs text-muted-foreground">{t!.schools.toLocaleString()} schools</p>
                </CardHeader>
              </Card>
              <Card>
                <CardHeader className="pb-2">
                  <CardDescription>Cost to serve</CardDescription>
                  <CardTitle className="tnum whitespace-nowrap text-xl sm:text-2xl">{m(t!.costMinor)}</CardTitle>
                  <p className="text-xs text-muted-foreground">{pct(t!.costMinor, t!.incomeMinor)} of income</p>
                </CardHeader>
              </Card>
              <Card>
                <CardHeader className="pb-2">
                  <CardDescription>Margin</CardDescription>
                  <CardTitle className={`tnum whitespace-nowrap text-xl sm:text-2xl ${t!.marginMinor < 0 ? "text-destructive" : ""}`}>{m(t!.marginMinor)}</CardTitle>
                  <p className="text-xs text-muted-foreground">{pct(t!.marginMinor, t!.incomeMinor)} of income</p>
                </CardHeader>
              </Card>
              <Card>
                <CardHeader className="pb-2">
                  <CardDescription>Schools costing more than they pay</CardDescription>
                  <CardTitle className={`tnum whitespace-nowrap text-xl sm:text-2xl ${data.lossMaking > 0 ? "text-destructive" : ""}`}>
                    {data.lossMaking.toLocaleString()}
                  </CardTitle>
                  <p className="text-xs text-muted-foreground">of {t!.schools.toLocaleString()}, over this period</p>
                </CardHeader>
              </Card>
            </div>

            <div className="grid gap-4 lg:grid-cols-2">
              <Card>
                <CardHeader className="pb-2">
                  <CardTitle className="text-base">Where the money came from</CardTitle>
                </CardHeader>
                <CardContent>
                  <table className="w-full text-sm">
                    <tbody>
                      <tr className="border-b">
                        <td className="py-2 pr-3">
                          <div>Subscriptions</div>
                          <div className="text-xs text-muted-foreground">{t!.subscriptionPayments.toLocaleString()} payments</div>
                        </td>
                        <td className="tnum whitespace-nowrap py-2 text-right align-top">{m(t!.subscriptionMinor)}</td>
                      </tr>
                      <tr className="border-b">
                        <td className="py-2 pr-3">
                          <div>Your cut of online fee payments</div>
                          <div className="text-xs text-muted-foreground">{t!.takeRatePayments.toLocaleString()} payments</div>
                        </td>
                        <td className="tnum whitespace-nowrap py-2 text-right align-top">{m(t!.takeRateMinor)}</td>
                      </tr>
                      <tr className="border-b">
                        <td className="py-2 pr-3">
                          <div>Message-credit bundles</div>
                          <div className="text-xs text-muted-foreground">{t!.creditPurchases.toLocaleString()} sold</div>
                        </td>
                        <td className="tnum whitespace-nowrap py-2 text-right align-top">{m(t!.creditSalesMinor)}</td>
                      </tr>
                      <tr className="font-medium">
                        <td className="py-2 pr-3">Income</td>
                        <td className="tnum whitespace-nowrap py-2 text-right">{m(t!.incomeMinor)}</td>
                      </tr>
                    </tbody>
                  </table>
                </CardContent>
              </Card>
              <Card>
                <CardHeader className="pb-2">
                  <CardTitle className="text-base">Where it went</CardTitle>
                </CardHeader>
                <CardContent>
                  <table className="w-full text-sm">
                    <tbody>
                      <tr className="border-b">
                        <td className="py-2 pr-3">
                          <div>Hosting</div>
                          <div className="text-xs text-muted-foreground">shared by pupils on roll</div>
                        </td>
                        <td className="tnum whitespace-nowrap py-2 text-right align-top">{m(t!.infraCostMinor)}</td>
                      </tr>
                      <tr className="border-b">
                        <td className="py-2 pr-3">
                          <div>Messages</div>
                          <div className="text-xs text-muted-foreground">
                          {t!.smsCount.toLocaleString()} SMS · {t!.whatsappCount.toLocaleString()} WhatsApp · {t!.emailCount.toLocaleString()} email
                        </div>
                        </td>
                        <td className="tnum whitespace-nowrap py-2 text-right align-top">{m(t!.messagingCostMinor)}</td>
                      </tr>
                      <tr className="border-b">
                        <td className="py-2 pr-3">
                          <div>Gateway fees</div>
                          <div className="text-xs text-muted-foreground">on subscriptions and bundles</div>
                        </td>
                        <td className="tnum whitespace-nowrap py-2 text-right align-top">{m(t!.gatewayFeeMinor)}</td>
                      </tr>
                      <tr className="border-b">
                        <td className="py-2 pr-3">
                          <div>Storage</div>
                          <div className="text-xs text-muted-foreground">{formatBytes(t!.storageBytes)} held now</div>
                        </td>
                        <td className="tnum whitespace-nowrap py-2 text-right align-top">{m(t!.storageCostMinor)}</td>
                      </tr>
                      <tr className="border-b">
                        <td className="py-2 pr-3">
                          <div>Agent commissions</div>
                          <div className="text-xs text-muted-foreground">earned in this period</div>
                        </td>
                        <td className="tnum whitespace-nowrap py-2 text-right align-top">{m(t!.commissionMinor)}</td>
                      </tr>
                      <tr className="font-medium">
                        <td className="py-2 pr-3">Cost to serve</td>
                        <td className="tnum whitespace-nowrap py-2 text-right">{m(t!.costMinor)}</td>
                      </tr>
                    </tbody>
                  </table>
                </CardContent>
              </Card>
            </div>

            {/* What one unit costs. A dash, not a zero, where nothing was used. */}
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-base">What one of each costs</CardTitle>
                <CardDescription>Averages over this period. A dash means there was none to average.</CardDescription>
              </CardHeader>
              <CardContent>
                <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
                  <div>
                    <dt className="text-xs text-muted-foreground">Cost per pupil, per month</dt>
                    <dd className="tnum text-lg font-medium">{unit(data.unit.costPerPupilMonthMinor)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">Income per pupil, per month</dt>
                    <dd className="tnum text-lg font-medium">{unit(data.unit.incomePerPupilMonthMinor)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">Cost per school, per month</dt>
                    <dd className="tnum text-lg font-medium">{unit(data.unit.costPerSchoolMonthMinor)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">Cost per 1,000 messages</dt>
                    <dd className="tnum text-lg font-medium">{unit(data.unit.costPer1000MessagesMinor)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">Gateway fee per charge</dt>
                    <dd className="tnum text-lg font-medium">{unit(data.unit.gatewayFeePerChargeMinor)}</dd>
                  </div>
                </dl>
                <p className="mt-4 text-xs text-muted-foreground">
                  {data.retention.paidInWindow === 0
                    ? "No school paid a subscription in this period."
                    : `${data.retention.lapsedNow.toLocaleString()} of the ${data.retention.paidInWindow.toLocaleString()} schools that paid a subscription in this period are not in a paid period today.`}
                </p>
              </CardContent>
            </Card>

            {/* Month by month. */}
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-base">Month by month</CardTitle>
                <CardDescription>
                  A month that has ended is closed and keeps the costs it closed with. Schools pay by the term or the
                  session, so income arrives in lumps — judge the margin over several months, not one.
                </CardDescription>
              </CardHeader>
              <CardContent className="overflow-x-auto p-0">
                {data.trend.length === 0 ? (
                  <p className="px-6 pb-6 text-sm text-muted-foreground">No month in this period has been calculated.</p>
                ) : (
                  <table className="w-full min-w-[640px] text-sm">
                    <thead>
                      <tr className="border-b text-left text-xs text-muted-foreground">
                        <th className="px-4 py-2 font-medium">Month</th>
                        <th className="px-4 py-2 text-right font-medium">Schools</th>
                        <th className="px-4 py-2 text-right font-medium">Pupils</th>
                        <th className="px-4 py-2 text-right font-medium">Income</th>
                        <th className="px-4 py-2 text-right font-medium">Cost</th>
                        <th className="px-4 py-2 text-right font-medium">Margin</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.trend.map((r) => (
                        <tr key={r.month} className="border-b last:border-0">
                          <td className="px-4 py-2">
                            {monthLabel(r.month.slice(0, 7), region)}
                            {!r.closed && <span className="ml-2 text-xs text-muted-foreground">to date</span>}
                          </td>
                          <td className="tnum whitespace-nowrap px-4 py-2 text-right">{r.schools.toLocaleString()}</td>
                          <td className="tnum whitespace-nowrap px-4 py-2 text-right">{r.pupils.toLocaleString()}</td>
                          <td className="tnum whitespace-nowrap px-4 py-2 text-right">{m(r.incomeMinor)}</td>
                          <td className="tnum whitespace-nowrap px-4 py-2 text-right">{m(r.costMinor)}</td>
                          <td className={`tnum px-4 py-2 text-right ${r.marginMinor < 0 ? "text-destructive" : ""}`}>{m(r.marginMinor)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </CardContent>
            </Card>

            {/* Per school. */}
            <Card id="schools">
              <CardHeader className="pb-2">
                <CardTitle className="text-base">
                  {q
                    ? `${data.schools.total.toLocaleString()} of ${t!.schools.toLocaleString()} schools match “${q}”`
                    : `${data.schools.total.toLocaleString()} schools`}
                </CardTitle>
                <CardDescription>
                  Each school over this period, in {cur}. Hosting is your monthly bill shared out by pupils on roll, so
                  it is an estimate of a school&apos;s share, not a measurement of what it used.
                </CardDescription>
                <form action="/operator/finance" method="get" className="flex flex-wrap items-center gap-2 pt-2">
                  {window !== 12 && <input type="hidden" name="window" value={window} />}
                  {sort !== "margin_asc" && <input type="hidden" name="sort" value={sort} />}
                  <Input name="q" defaultValue={q} placeholder="Find a school by name" className="w-64" aria-label="Find a school by name" />
                  <Button type="submit" variant="outline" size="sm">Search</Button>
                  {q && (
                    <Link href={href({ q: "" })} scroll={false} className="text-sm underline">
                      Clear
                    </Link>
                  )}
                </form>
                <div className="flex flex-wrap items-center gap-2 pt-1 text-sm">
                  <span className="text-muted-foreground">Order:</span>
                  {FINANCE_SORTS.map((s) => (
                    <Link
                      key={s}
                      href={`${href({ sort: s })}#schools`}
                      aria-current={s === sort ? "true" : undefined}
                      className={s === sort ? "font-medium" : "underline"}
                    >
                      {SORT_LABELS[s]}
                    </Link>
                  ))}
                </div>
              </CardHeader>
              <CardContent className="overflow-x-auto p-0">
                {data.schools.rows.length === 0 ? (
                  <p className="px-6 pb-6 text-sm text-muted-foreground">
                    {q ? "No school with that name has figures in this period." : "No school has figures in this period yet."}
                  </p>
                ) : (
                  <table className="w-full min-w-[1100px] text-sm">
                    <thead>
                      <tr className="border-b text-left text-xs text-muted-foreground">
                        <th className="px-4 py-2 font-medium">School</th>
                        <th className="px-4 py-2 text-right font-medium">Pupils</th>
                        <th className="px-4 py-2 text-right font-medium">Income</th>
                        <th className="px-4 py-2 text-right font-medium">Hosting</th>
                        <th className="px-4 py-2 text-right font-medium">Messages</th>
                        <th className="px-4 py-2 text-right font-medium">Gateway</th>
                        <th className="px-4 py-2 text-right font-medium">Storage</th>
                        <th className="px-4 py-2 text-right font-medium">Commission</th>
                        <th className="px-4 py-2 text-right font-medium">Cost</th>
                        <th className="px-4 py-2 text-right font-medium">Margin</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.schools.rows.map((r) => (
                        <tr key={r.schoolId} className="border-b last:border-0">
                          <td className="min-w-[12rem] px-4 py-2">
                            <Link href={`/operator/schools/${r.schoolId}`} className="underline">
                              {r.name}
                            </Link>
                          </td>
                          <td className="tnum whitespace-nowrap px-4 py-2 text-right">{r.pupils.toLocaleString()}</td>
                          <td className="tnum whitespace-nowrap px-4 py-2 text-right" title={`Subscriptions ${m(r.subscriptionMinor)} · fee cut ${m(r.takeRateMinor)} · bundles ${m(r.creditSalesMinor)}`}>
                            {m(r.incomeMinor)}
                          </td>
                          <td className="tnum whitespace-nowrap px-4 py-2 text-right">{m(r.infraCostMinor)}</td>
                          <td className="tnum whitespace-nowrap px-4 py-2 text-right" title={`${r.messages.toLocaleString()} messages`}>
                            {m(r.messagingCostMinor)}
                          </td>
                          <td className="tnum whitespace-nowrap px-4 py-2 text-right">{m(r.gatewayFeeMinor)}</td>
                          <td className="tnum whitespace-nowrap px-4 py-2 text-right">{m(r.storageCostMinor)}</td>
                          <td className="tnum whitespace-nowrap px-4 py-2 text-right">{m(r.commissionMinor)}</td>
                          <td className="tnum whitespace-nowrap px-4 py-2 text-right">{m(r.costMinor)}</td>
                          <td className={`tnum px-4 py-2 text-right font-medium ${r.marginMinor < 0 ? "text-destructive" : ""}`}>
                            {m(r.marginMinor)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {pages > 1 && (
                  <div className="flex items-center justify-between border-t px-4 py-2 text-sm">
                    <span className="text-muted-foreground">
                      Page {page} of {pages}
                    </span>
                    <span className="flex gap-3">
                      {page > 1 && <Link href={`${href({ page: page - 1 })}#schools`} className="underline">← Previous</Link>}
                      {page < pages && <Link href={`${href({ page: page + 1 })}#schools`} className="underline">Next →</Link>}
                    </span>
                  </div>
                )}
              </CardContent>
            </Card>

            {data.otherCurrencies.length > 0 && (
              <Card>
                <CardHeader className="pb-2">
                  <CardTitle className="text-base">Income in other currencies</CardTitle>
                  <CardDescription>
                    Not included in anything above. The platform holds no exchange rate, so these are shown in the
                    currency they were paid in, less only the gateway fee charged in that currency.
                  </CardDescription>
                </CardHeader>
                <CardContent className="overflow-x-auto p-0">
                  <table className="w-full min-w-[640px] text-sm">
                    <thead>
                      <tr className="border-b text-left text-xs text-muted-foreground">
                        <th className="px-4 py-2 font-medium">Currency</th>
                        <th className="px-4 py-2 text-right font-medium">Schools</th>
                        <th className="px-4 py-2 text-right font-medium">Subscriptions</th>
                        <th className="px-4 py-2 text-right font-medium">Fee cut</th>
                        <th className="px-4 py-2 text-right font-medium">Bundles</th>
                        <th className="px-4 py-2 text-right font-medium">Gateway fees</th>
                        <th className="px-4 py-2 text-right font-medium">Income less fees</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.otherCurrencies.map((o) => (
                        <tr key={o.currency} className="border-b last:border-0">
                          <td className="px-4 py-2 font-medium">{o.currency}</td>
                          <td className="tnum whitespace-nowrap px-4 py-2 text-right">{o.schools.toLocaleString()}</td>
                          <td className="tnum whitespace-nowrap px-4 py-2 text-right">{formatMoney(o.subscriptionMinor, o.currency)}</td>
                          <td className="tnum whitespace-nowrap px-4 py-2 text-right">{formatMoney(o.takeRateMinor, o.currency)}</td>
                          <td className="tnum whitespace-nowrap px-4 py-2 text-right">{formatMoney(o.creditSalesMinor, o.currency)}</td>
                          <td className="tnum whitespace-nowrap px-4 py-2 text-right">{formatMoney(o.gatewayFeeMinor, o.currency)}</td>
                          <td className="tnum whitespace-nowrap px-4 py-2 text-right">{formatMoney(o.incomeMinor - o.gatewayFeeMinor - o.commissionMinor, o.currency)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </CardContent>
              </Card>
            )}

            <div id="costs" className="scroll-mt-20">
              <CostRatesForm initial={data.rates} />
            </div>

            <p className="text-xs text-muted-foreground">
              How to read this page: income is money received in the month it was received. Messages and gateway fees
              are counted from the records of what was sent and charged. Hosting and storage are your stated monthly
              prices, in proportion to the part of the month that has passed. Months before this page was first
              calculated were filled in using today&apos;s pupil numbers and stored files, which is the only figure
              the platform keeps for each.
            </p>
          </>
        )}
      </div>
    </AppShell>
  );
}
