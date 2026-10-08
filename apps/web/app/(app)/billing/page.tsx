import type { AddonOfferDto, BillingOverviewDto, ReferralInfoDto, Serialized } from "@sms/types";
import { hasPermission } from "@/lib/permissions";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import Link from "next/link";
import { apiGet } from "@/lib/api";
import { AppShell } from "@/components/shell/AppShell";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { money, regionOf, shortDate, titleCase } from "@/lib/format";
import { BillingCheckout } from "@/components/billing/BillingCheckout";
import { PaymentVerifyBanner } from "@/components/billing/PaymentVerifyBanner";
import { CreditVerifyBanner } from "@/components/billing/CreditVerifyBanner";
import { ReferralPanel } from "@/components/billing/ReferralPanel";
import { AutoRenewCard } from "@/components/billing/AutoRenewCard";
import { TrueUpCard } from "@/components/billing/TrueUpCard";
import { AddonShop } from "@/components/billing/AddonShop";
import { MessageCreditsCard } from "@/components/billing/MessageCreditsCard";
import { PageHeader } from "@/components/shell/PageHeader";
import type { SchoolStorageDto } from "@sms/types";
import { StorageBreakdown } from "@/components/storage/StorageBreakdown";

export const dynamic = "force-dynamic";

type Overview = Serialized<BillingOverviewDto>;

const STATUS_VARIANT: Record<string, "default" | "secondary" | "destructive" | "outline"> = {
  ACTIVE: "secondary",
  PAST_DUE: "destructive",
  CANCELED: "outline",
};
/**
 * What each state MEANS to a school reading its own payment history — not the
 * raw enum. "Pending" on a row from three weeks ago read as "your money is on
 * its way", which was the one thing it was not: nobody had been charged.
 *
 * ABANDONED is deliberately muted and not alarming. Starting a checkout and
 * changing your mind is normal, and dressing it as a failure invites a support
 * call about a problem that does not exist.
 */
const PAYMENT_STATE: Record<
  string,
  { label: string; variant: "default" | "secondary" | "destructive" | "outline"; hint?: string }
> = {
  PAID: { label: "Paid", variant: "secondary" },
  PENDING: { label: "Awaiting payment", variant: "default", hint: "Checkout started — complete it at the gateway to activate this plan." },
  ABANDONED: { label: "Not completed", variant: "outline", hint: "This checkout was never paid. Nobody was charged." },
  FAILED: { label: "Failed", variant: "destructive", hint: "The payment did not go through. Nobody was charged." },
};

export default async function BillingPage({
  searchParams,
}: {
  searchParams: { verify?: string; verifyCredits?: string; paymentsPage?: string };
}) {
  const session = await auth();
  const user = session!.user;
  // Dates follow the SCHOOL's timezone, not the platform's.
  const region = regionOf(user);
  // Gate BEFORE fetching. This page had no gate at all: all three reads
  // require billing.read, which 14 of 18 roles lack, so every one of them
  // loaded a billing page that fired three authenticated round-trips and
  // rendered nothing. Redirecting is what the rest of the app does.
  if (!hasPermission(user.permissions, "billing.read")) redirect("/dashboard");

  // WHICH PAGE OF THE PAYMENT RECORD. The history used to be the 50 most recent
  // with no way past them: a school crosses 50 in its fourth year, and the only
  // place a payment's id — and so its receipt — appears is this list.
  const paymentsPage = Math.max(1, Number(searchParams?.paymentsPage ?? 1) || 1);

  const [data, addonOffers, referral, credits, storage] = await Promise.all([
    apiGet<Overview>(`/billing${paymentsPage > 1 ? `?paymentsPage=${paymentsPage}` : ""}`),
    // The add-on shop. Falls back to empty independently: a failure here must
    // not blank the subscription overview beside it.
    apiGet<Serialized<AddonOfferDto>[]>("/billing/addons").then((r) => r ?? []),
    apiGet<Serialized<ReferralInfoDto>>("/billing/referral"),
    apiGet<{ balance: number; bundles: { id: string; credits: number; priceMinor: number }[] }>("/billing/credits"),
    // Its own fallback: a storage read that fails must not take the bill with it.
    apiGet<Serialized<SchoolStorageDto>>("/billing/storage").catch(() => null),
  ]);
  const canManage = hasPermission(user.permissions, "billing.manage");

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="billing" permissions={user.permissions}>
      <div className="space-y-6">
        {/* Straight after the gateway redirect: settle, then say what the
            money bought. Above everything, because it answers the question the
            school came back with. */}
        {searchParams?.verify && <PaymentVerifyBanner reference={searchParams.verify} />}
        {/* The credit-bundle return. The checkout has always sent Paystack this
            callback and the API has always had the endpoint — nothing on the
            page called it, so the redirect landed here and did nothing. */}
        {searchParams?.verifyCredits && <CreditVerifyBanner reference={searchParams.verifyCredits} />}

        <PageHeader title={<>Billing &amp; Subscription</>} subtitle={<>Your platform subscription. Pricing is per active student; paying activates your plan automatically.</>} />

        {data === null ? (
          /* NOT a permission problem. The gate above already redirected anyone
             without billing.read, so reaching here with null means the read
             itself failed — the API is unreachable, or the subscription record
             is missing. Saying "no access" sent people to their school admin
             for something only support can fix. */
          <Alert variant="info">
            <AlertTitle>Billing details are unavailable</AlertTitle>
            <AlertDescription>
              We could not load your subscription just now. Your plan and access are unaffected. Please refresh,
              and contact support if it persists.
            </AlertDescription>
          </Alert>
        ) : (
          <>
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  Current plan: {data.subscription.plan}
                  <Badge variant={STATUS_VARIANT[data.subscription.status] ?? "outline"}>
                    {titleCase(data.subscription.status.replace("_", " "))}
                  </Badge>
                  {data.subscription.effectivePlan !== data.subscription.plan && (
                    <Badge variant="destructive">Limited to {data.subscription.effectivePlan}</Badge>
                  )}
                  {/* A PRIZE IS NOT A PURCHASE, and the page must not read as
                      though it were. A STANDARD school lifted to ENTERPRISE by
                      a scholarship showed "Current plan: STANDARD" beside
                      twenty-seven open modules, with nothing saying why or
                      until when — a figure a reader cannot account for is one
                      they stop trusting, including the ones that are right. */}
                  {data.subscription.granted && (
                    <Badge variant="secondary">
                      {data.subscription.granted.plan} until{" "}
                      {shortDate(data.subscription.granted.until, region)}
                    </Badge>
                  )}
                </CardTitle>
                <CardDescription>
                  {data.activeStudents} active student{data.activeStudents === 1 ? "" : "s"}
                  {" · "}
                  {data.subscription.granted && (
                    <span className="block text-sm">
                      {data.subscription.granted.reason ?? "An awarded period"} — every{" "}
                      {data.subscription.granted.plan} module is open to you until{" "}
                      {shortDate(data.subscription.granted.until, region)} at no charge. Your own plan is
                      still {data.subscription.plan} and your bill does not change; after that date the
                      extra modules close.
                    </span>
                  )}
                  {data.subscription.currentPeriodEnd
                    ? `Renews ${shortDate(data.subscription.currentPeriodEnd, region)}`
                    : "No active paid period"}
                  {data.subscription.priceMinor != null &&
                    ` · Last charged ${money(data.subscription.priceMinor, data.subscription.currency ?? "NGN")}`}
                </CardDescription>
                {/* TWO CURRENCIES, AND THEY ARE NOT THE SAME QUESTION.
                    What a school pays the PLATFORM and what it charges FAMILIES
                    are separate: the subscription is sold in the currencies the
                    platform ships prices for (`planCurrencies`), and the school
                    bills its own families in `school.currency`.
                    Reported as confusing by a school seeing GHS on its
                    dashboard and naira here — measured, both figures were
                    correct and NOTHING said they were different things. A
                    number a reader cannot account for is one they distrust,
                    including the ones that are right. */}
                {data.subscription.currency &&
                  data.subscription.currency !== region.currency && (
                    <CardDescription className="mt-1 text-xs">
                      Your subscription is billed in {data.subscription.currency}. That is separate from
                      the {region.currency} you charge families — school fees are unaffected by this.
                    </CardDescription>
                  )}
              </CardHeader>
              {data.subscription.status === "PAST_DUE" && (
                <CardContent>
                  <Alert variant="info">
                    <AlertTitle>Payment overdue</AlertTitle>
                    <AlertDescription>
                      Renew to restore your full plan. After the grace period the school is limited to the Standard plan
                      until payment is received.
                    </AlertDescription>
                  </Alert>
                </CardContent>
              )}
            </Card>

            {(data.trueUp || data.seatArrearsMinor > 0) && (
              <TrueUpCard
                trueUp={data.trueUp}
                seatArrearsMinor={data.seatArrearsMinor}
                currency={data.subscription.currency ?? "NGN"}
                canManage={canManage}
              />
            )}

            {/* Below the plan comparison on purpose: a school should see what a
                tier costs before it starts assembling one out of parts. */}
            <AddonShop offers={addonOffers} canBuy={canManage} />

            {/* WHAT THE SCHOOL STORES. Files are kept on the platform's storage
                and paid for by it; a school should be able to see its own share. */}
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Storage used</CardTitle>
              </CardHeader>
              <CardContent>
                {storage ? (
                  <StorageBreakdown usage={storage} />
                ) : (
                  <p className="text-sm text-destructive">
                    Storage use could not be loaded. This is not a report that nothing is stored — reload to try again.
                  </p>
                )}
              </CardContent>
            </Card>

            <BillingCheckout
              quotes={data.quotes}
              activeStudents={data.activeStudents}
              canManage={canManage}
              currencyAvailability={data.currencyAvailability}
              preferredCurrency={data.preferredCurrency}
              currentPeriodEnd={data.subscription.currentPeriodEnd}
            />

            {data.planChangeCreditMinor > 0 && (
              <p className="text-xs text-muted-foreground">
                Switching plans mid-period? Your unused time is worth about{" "}
                <span className="tnum font-medium text-foreground">
                  {/* was a hand-rolled en-NG Intl formatter dividing by 100 —
                      the one line on this page that skipped the shared helper,
                      so it printed a different format from every figure beside
                      it and would be 100x wrong in a zero-decimal currency. */}
                  {money(data.planChangeCreditMinor, data.subscription.currency ?? "NGN")}
                </span>{" "}
                — it is deducted automatically from the plan-change charge, and the new plan runs a full cycle
                from the day you pay.
              </p>
            )}

            <AutoRenewCard autoRenew={data.autoRenew} cardLast4={data.cardLast4} canManage={canManage} />

            {/* A null read is "could not ask", not "you have none" — rendering
                nothing made a failed fetch look like an empty balance and an
                absent referral programme. */}
            {credits ? (
              <MessageCreditsCard balance={credits.balance} bundles={[...credits.bundles]} canManage={canManage} />
            ) : (
              <p className="text-xs text-muted-foreground">Message credits could not be loaded just now.</p>
            )}

            {referral ? (
              <ReferralPanel initial={referral} canManage={canManage} />
            ) : (
              <p className="text-xs text-muted-foreground">Your referral details could not be loaded just now.</p>
            )}

            <Card>
              <CardHeader>
                <CardTitle>Payment history</CardTitle>
                <CardDescription>
                  Your platform subscription payments, most recent first. Only rows marked
                  <span className="font-medium"> Paid</span> were charged.
                </CardDescription>
              </CardHeader>
              <CardContent>
                {data.payments.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No payments yet.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b text-left text-muted-foreground">
                          <th className="py-2 pr-4 font-medium">Date</th>
                          <th className="py-2 pr-4 font-medium">Plan</th>
                          <th className="py-2 pr-4 font-medium">Cycle</th>
                          <th className="py-2 pr-4 font-medium">Seats</th>
                          <th className="py-2 pr-4 font-medium">Amount</th>
                          <th className="py-2 pr-4 font-medium">Status</th>
                          <th className="py-2 pr-4 font-medium">Period end</th>
                          <th className="py-2 pr-4 font-medium">Receipt</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.payments.map((pmt) => (
                          <tr key={pmt.id} className="border-b last:border-0">
                            <td className="py-2 pr-4">{shortDate(pmt.createdAt, region)}</td>
                            <td className="py-2 pr-4">{pmt.plan}</td>
                            <td className="py-2 pr-4">{titleCase(pmt.billingCycle)}</td>
                            <td className="py-2 pr-4 tabular-nums">{pmt.seats}</td>
                            <td className="py-2 pr-4 tabular-nums">{money(pmt.amountMinor, pmt.currency)}</td>
                            <td className="py-2 pr-4">
                              <Badge
                                variant={PAYMENT_STATE[pmt.status]?.variant ?? "outline"}
                                title={PAYMENT_STATE[pmt.status]?.hint}
                              >
                                {PAYMENT_STATE[pmt.status]?.label ?? titleCase(pmt.status)}
                              </Badge>
                            </td>
                            <td className="py-2 pr-4">{pmt.periodEnd ? shortDate(pmt.periodEnd, region) : "—"}</td>
                            <td className="py-2 pr-4">
                              {/* Only a PAID row has a receipt — there is no such
                                  thing as a receipt for money never received. */}
                              {pmt.status === "PAID" ? (
                                <a
                                  className="underline underline-offset-2 hover:no-underline"
                                  href={`/api/sms/billing/payments/${pmt.id}/receipt.pdf`}
                                >
                                  Receipt
                                </a>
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

                {/* WHAT IS SHOWN OUT OF WHAT WAS PAID, and a way back through it.
                    The card used to say "(latest 50)" and stop there — naming a
                    limit while offering no way past it. Every payment's receipt
                    is reachable only through its row, so the older rows being
                    absent meant the receipts were too. */}
                {data.paymentsTotal > 0 && (
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>
                      Showing {(data.paymentsPage - 1) * data.paymentsPageSize + 1}–
                      {Math.min(data.paymentsPage * data.paymentsPageSize, data.paymentsTotal)} of{" "}
                      {data.paymentsTotal}
                    </span>
                    {data.paymentsTotal > data.paymentsPageSize && (
                      <span className="flex items-center gap-3">
                        {data.paymentsPage > 1 && (
                          <Link
                            href={`/billing?paymentsPage=${data.paymentsPage - 1}`}
                            className="underline underline-offset-2"
                          >
                            Newer
                          </Link>
                        )}
                        <span>
                          Page {data.paymentsPage} of{" "}
                          {Math.max(1, Math.ceil(data.paymentsTotal / data.paymentsPageSize))}
                        </span>
                        {data.paymentsPage * data.paymentsPageSize < data.paymentsTotal && (
                          <Link
                            href={`/billing?paymentsPage=${data.paymentsPage + 1}`}
                            className="underline underline-offset-2"
                          >
                            Older
                          </Link>
                        )}
                      </span>
                    )}
                  </div>
                )}
              </CardContent>
            </Card>
          </>
        )}
      </div>
    </AppShell>
  );
}
