import type { InvoiceDetailDto, Serialized } from "@sms/types";
import { inFinanceReadScope } from "@sms/types";
import { hasPermission } from "@/lib/permissions";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { AppShell } from "@/components/shell/AppShell";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { dateTime, money, regionOf, shortDate, titleCase } from "@/lib/format";
import { RecordPaymentForm } from "@/components/fees/RecordPaymentForm";
import { InvoiceActions } from "@/components/fees/InvoiceActions";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { PayOnlineButton } from "@/components/fees/PayOnlineButton";
import { ReportProblemForm } from "@/components/fees/ReportProblemForm";
import { MobileMoneyButton } from "@/components/fees/MobileMoneyButton";
import { VerifyPaymentBanner } from "@/components/fees/VerifyPaymentBanner";
import { VirtualAccountCard } from "@/components/fees/VirtualAccountCard";
import { PaymentPlanCard } from "@/components/fees/PaymentPlanCard";
import { AdjustmentsPanel } from "@/components/fees/AdjustmentsPanel";
import { CreditPanel } from "@/components/fees/CreditPanel";
import type { CreditBalanceDto, InvoiceAdjustmentDto, PaymentAttemptDto, PaymentPlanDto, VirtualAccountDto } from "@sms/types";

export const dynamic = "force-dynamic";

type InvoiceDetail = Serialized<InvoiceDetailDto>;

export default async function InvoiceDetailPage({ params }: { params: { id: string } }) {
  const session = await auth();
  const user = session!.user;
  // Dates follow the SCHOOL's timezone, not the platform's.
  const region = regionOf(user);
  // Same gate as the fees list. Without it, the 12 roles that hold no fee.read
  // reached this page, asked the API for an invoice, were refused, and got a
  // "not found" — which says the invoice does not exist rather than that this
  // is not theirs to open.
  if (!hasPermission(user.permissions, "fee.read")) redirect("/dashboard");
  const inv = await apiGet<InvoiceDetail>(`/invoices/${params.id}`);
  if (!inv) notFound();
  const canManage = hasPermission(user.permissions, "fee.manage");
  const canApprove = hasPermission(user.permissions, "fee.approve");
  // A cashier records payments (`fee.payment.record`) without managing fees;
  // everything they record waits for a fee.approve holder.
  const recordOnly = !canManage && hasPermission(user.permissions, "fee.payment.record");
  const canRecord = canManage || recordOnly;
  const [virtualAccount, plan, adjustments, credit, payAvailability, attempts] = await Promise.all([
    apiGet<Serialized<VirtualAccountDto>>(`/students/${inv.studentId}/virtual-account`),
    apiGet<Serialized<PaymentPlanDto>>(`/invoices/${inv.id}/plan`),
    canManage ? apiGet<Serialized<InvoiceAdjustmentDto>[]>(`/invoices/${inv.id}/adjustments`) : Promise.resolve(null),
    apiGet<Serialized<CreditBalanceDto>>(`/students/${inv.studentId}/credit`),
    // PRE-FLIGHT, in the same round of fetches so it costs no latency: can this
    // invoice actually be paid online right now? Answered before the payer is
    // shown a button, rather than after they click one.
    apiGet<{ available: boolean; reason: string | null; payer?: boolean }>(`/invoices/${inv.id}/pay/availability`),
    // Every online checkout opened on this bill (stage 4) — the answer to "I
    // paid but it shows unpaid", for the family and the finance office alike.
    apiGet<{ items: Serialized<PaymentAttemptDto>[]; total: number }>(`/invoices/${inv.id}/attempts`),
  ]);
  const overpaidMinor = Math.max(0, inv.amountPaidMinor - inv.totalMinor);
  // The payment page names every invoice a payment touches — finance only.
  const financeSees = inFinanceReadScope(user.roles);
  // Money received, while there is a balance to receive it against. Refunds are
  // not recorded here any more (stage 7a): they are asked for on the payment.
  const payable = canRecord && inv.status !== "CANCELLED" && inv.status !== "DRAFT" && inv.status !== "PAID";
  const canRefund = financeSees && hasPermission(user.permissions, "fee.refund.request");

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="fees" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Link href="/fees" className="text-sm text-muted-foreground hover:underline">
            ← All invoices
          </Link>
          {/* The whole account, not one bill — for the family as much as the office. */}
          <Link href={`/fees/students/${inv.studentId}/statement`} className="text-sm text-primary hover:underline">
            Account statement →
          </Link>
        </div>

        <VerifyPaymentBanner invoiceId={inv.id} />

        {/* A family's way to the finance office about THIS bill (8c). */}
        {!financeSees && inv.status !== "DRAFT" && (
          <ReportProblemForm
            invoiceId={inv.id}
            payments={inv.payments.map((p) => ({ id: p.id, label: `${dateTime(p.paidAt, region)} — ${money(p.amountMinor, inv.currency)} by ${p.method.toLowerCase().replace(/_/g, " ")}` }))}
          />
        )}

        <VirtualAccountCard studentId={inv.studentId} initial={virtualAccount} canManage={canManage} />

        {inv.status !== "DRAFT" && inv.status !== "CANCELLED" && (
          <PaymentPlanCard
            invoiceId={inv.id}
            totalMinor={inv.totalMinor}
            currency={inv.currency}
            initial={plan}
            canManage={canManage}
          />
        )}

        <CreditPanel
          invoiceId={inv.id}
          studentId={inv.studentId}
          currency={inv.currency}
          initial={credit}
          canManage={canManage}
          overpaidMinor={overpaidMinor}
          // Credit applies only to an OPEN bill (the API refuses a draft or a
          // cancelled one) — so a cancelled invoice is not offered it.
          balanceDueMinor={inv.status === "ISSUED" || inv.status === "PARTIALLY_PAID" ? inv.balanceMinor : 0}
        />

        {canManage && adjustments && inv.status !== "DRAFT" && inv.status !== "CANCELLED" && (
          <AdjustmentsPanel
            invoiceId={inv.id}
            currency={inv.currency}
            initial={adjustments}
            canApprove={canApprove}
            selfId={user.id}
          />
        )}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="font-mono text-xl font-semibold tracking-tight">{inv.reference}</h1>
            {/* WHOSE bill and WHAT FOR — the same words as every email, PDF and
                gateway record about it, so it can be matched by eye. */}
            {inv.pupil?.name && (
              <p className="mt-1 text-sm font-medium">
                {[inv.pupil.name, inv.pupil.className, inv.pupil.admissionNumber ? `Adm. no. ${inv.pupil.admissionNumber}` : null].filter(Boolean).join(" · ")}
              </p>
            )}
            {inv.purpose && <p className="mt-0.5 text-sm">For: {inv.purpose}</p>}
            <p className="mt-1 text-sm text-muted-foreground">Due {shortDate(inv.dueDate, region)}</p>
            <p className="mt-1 flex flex-wrap gap-3 text-sm">
              {/* A DRAFT is not a bill: the API refuses its PDF to a family, so
                  the link is offered to them only once it is issued. */}
              {(inv.status !== "DRAFT" || inFinanceReadScope(user.roles)) && (
                <a className="underline" href={`/api/sms/invoices/${inv.id}/document.pdf`}>Download invoice (PDF)</a>
              )}
              {inv.scheduleId && inFinanceReadScope(user.roles) && (
                <Link className="text-muted-foreground underline" href={`/fees/schedules/${inv.scheduleId}`}>From a fee schedule</Link>
              )}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {inv.overdue && <Badge variant="destructive">Overdue</Badge>}
            <Badge>{titleCase(inv.status)}</Badge>
            {canManage && (
              <InvoiceActions
                invoiceId={inv.id}
                status={inv.status}
                currency={inv.currency}
                amountPaidMinor={inv.amountPaidMinor}
                pendingApprovalMinor={inv.pendingApprovalMinor}
                pendingCancellation={inv.pendingCancellation}
              />
            )}
          </div>
        </div>

        {inv.status === "CANCELLED" && (
          <Alert>
            <AlertTitle>Cancelled{inv.cancelledAt ? ` on ${shortDate(inv.cancelledAt, region)}` : ""}</AlertTitle>
            <AlertDescription>
              {inv.cancellationReason ?? "This invoice was cancelled before the reason was recorded."}
            </AlertDescription>
          </Alert>
        )}

        <div className="grid gap-4 sm:grid-cols-3">
          <Card>
            <CardHeader><CardDescription>Total</CardDescription><CardTitle className="text-2xl">{money(inv.totalMinor, inv.currency)}</CardTitle></CardHeader>
          </Card>
          <Card>
            <CardHeader><CardDescription>Paid</CardDescription><CardTitle className="text-2xl">{money(inv.amountPaidMinor, inv.currency)}</CardTitle></CardHeader>
          </Card>
          <Card>
            <CardHeader>
              <CardDescription>Balance</CardDescription>
              <CardTitle className="text-2xl">{money(inv.balanceMinor, inv.currency)}</CardTitle>
              {/* A cancelled bill is withdrawn: its unpaid figure is not owed,
                  and must not read as a debt. */}
              {inv.status === "CANCELLED" && <p className="pt-1 text-xs text-muted-foreground">Not owed — this invoice is cancelled.</p>}
              {/* MONEY AWAITING APPROVAL IS WHY A BURSAR IS BLOCKED.
                  The API counts pending payments against the outstanding
                  balance — money queued to post is money committed — and refuses
                  a second payment for the same balance. `pendingApprovalMinor`
                  has been on this DTO all along and was rendered nowhere, so the
                  figure that explains the refusal was the one number not on the
                  screen. Shown only when there is some. */}
              {inv.pendingApprovalMinor > 0 && (
                <p className="pt-1 text-xs text-amber-600 dark:text-amber-400">
                  {money(inv.pendingApprovalMinor, inv.currency)} awaiting approval — already counted against this
                  balance, so it cannot be paid twice.
                </p>
              )}
              {/* A refund decided and not yet sent (stage 7a): the family was told
                  "approved" by notification, and the bill must agree. */}
              {inv.refundsInProgress.map((r) => (
                <p key={r.number} className="pt-1 text-xs text-muted-foreground">
                  Refund {r.number} of {money(r.amountMinor, inv.currency)} is on its way back
                  {r.status === "PROCESSING" ? " — with the card provider" : ""}. The balance changes when it has been sent.
                </p>
              ))}
            </CardHeader>
          </Card>
        </div>

        <Card>
          <CardHeader><CardTitle className="text-base">Line items</CardTitle></CardHeader>
          <CardContent className="p-0">
            <table className="w-full text-sm">
              <tbody>
                {inv.lineItems.map((l) => (
                  <tr key={l.id} className="border-b border-border last:border-0">
                    <td className="px-4 py-2.5">{l.description}</td>
                    <td className="px-4 py-2.5 text-muted-foreground">×{l.quantity}</td>
                    <td className="px-4 py-2.5 text-right">{money(l.amountMinor * l.quantity, inv.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Payments</CardTitle>
            {canRefund && inv.payments.length > 0 && (
              <CardDescription>To give money back, open the payment and use its Refunds section.</CardDescription>
            )}
          </CardHeader>
          <CardContent className="p-0">
            {inv.payments.length === 0 ? (
              <p className="px-4 py-3 text-sm text-muted-foreground">No payments recorded yet.</p>
            ) : (
              <table className="w-full text-sm">
                <tbody>
                  {inv.payments.map((p) => (
                    <tr key={p.id} className="border-b border-border last:border-0">
                      <td className="px-4 py-2.5">{money(p.amountMinor, inv.currency)}</td>
                      <td className="px-4 py-2.5 text-muted-foreground">
                        {titleCase(p.method)}
                        {/* A refund (including money moved off the bill into
                            credit) is not a payment received — say so. */}
                        {p.kind !== "PAYMENT" && <span className="block text-xs">{p.chargeback ? "Chargeback — returned by the payer's bank" : titleCase(p.kind)}</span>}
                      </td>
                      <td className="px-4 py-2.5 text-right text-muted-foreground">{dateTime(p.paidAt, region)}</td>
                      <td className="px-4 py-2.5 text-right">
                        <span className="inline-flex flex-col items-end gap-1 sm:flex-row sm:gap-3">
                          {financeSees && (
                            <Link href={`/fees/payments/${p.id}`} className="text-sm text-muted-foreground hover:underline">
                              Details
                            </Link>
                          )}
                          {/* Nobody at the school sent a chargeback, so there is no
                              refund document to print for it (stage 7b). */}
                          {p.status === "POSTED" && !p.chargeback && (
                            <a
                              href={`/api/sms/payments/${p.id}/receipt.pdf`}
                              className="text-sm text-primary hover:underline"
                              download
                            >
                              {p.receiptNumber ? `Receipt ${p.receiptNumber}` : "Receipt"}
                            </a>
                          )}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardContent>
        </Card>

        {/* WHERE THE PAID FIGURE COMES FROM (stage 5). "Paid" is the sum of the
            money APPLIED to this bill — which can include part of a payment
            recorded on another of the pupil's bills, and leave out money moved
            off this one. Shown once anything has been applied, so the Paid card
            above can always be traced to its rows. */}
        {inv.allocations.length > 0 && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Where the paid figure comes from</CardTitle>
              <CardDescription>
                Every amount applied to this invoice — {money(inv.amountPaidMinor, inv.currency)} in all. A refund, a reversal or money
                moved to credit shows as a minus.
              </CardDescription>
            </CardHeader>
            <CardContent className="overflow-x-auto p-0">
              <table className="w-full min-w-[32rem] text-sm">
                <thead className="border-b text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2 font-medium">When</th>
                    <th className="px-4 py-2 font-medium">Amount</th>
                    <th className="px-4 py-2 font-medium">From</th>
                    <th className="px-4 py-2 font-medium">Note</th>
                  </tr>
                </thead>
                <tbody>
                  {inv.allocations.map((a) => (
                    <tr key={a.id} className="border-b border-border last:border-0">
                      <td className="whitespace-nowrap px-4 py-2 text-muted-foreground">{dateTime(a.createdAt, region)}</td>
                      <td className={`whitespace-nowrap px-4 py-2 ${a.amountMinor < 0 ? "text-destructive" : ""}`}>{money(a.amountMinor, inv.currency)}</td>
                      <td className="px-4 py-2">
                        {titleCase(a.payment.kind)} · {titleCase(a.payment.method)}
                        {a.payment.reference ? <span className="text-xs text-muted-foreground"> · ref {a.payment.reference}</span> : null}
                        {a.payment.invoiceId !== inv.id && <span className="block text-xs text-muted-foreground">recorded on another of this pupil&apos;s invoices</span>}
                        {financeSees && (
                          <Link href={`/fees/payments/${a.paymentId}`} className="block text-xs text-primary hover:underline">Open the payment</Link>
                        )}
                      </td>
                      <td className="px-4 py-2 text-muted-foreground">{a.reversesId ? "Reverses an earlier amount" : a.reason ?? ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </CardContent>
          </Card>
        )}

        {attempts === null ? (
          <p className="text-sm text-muted-foreground">Online payment attempts could not be loaded — reload to try again.</p>
        ) : attempts.items.length > 0 && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Online payment attempts</CardTitle>
              <CardDescription>
                Every card checkout opened for this invoice. A checkout left unfinished is shown as abandoned — if money was taken
                anyway, it is still recorded the moment it arrives.
              </CardDescription>
            </CardHeader>
            <CardContent className="overflow-x-auto p-0">
              <table className="w-full min-w-[36rem] text-sm">
                <thead className="border-b text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2 font-medium">Started</th>
                    <th className="px-4 py-2 font-medium">By</th>
                    <th className="px-4 py-2 font-medium">Amount</th>
                    <th className="px-4 py-2 font-medium">Outcome</th>
                    <th className="px-4 py-2 font-medium">Reference</th>
                  </tr>
                </thead>
                <tbody>
                  {attempts.items.map((a) => (
                    <tr key={a.id} className="border-b border-border last:border-0">
                      <td className="whitespace-nowrap px-4 py-2 text-muted-foreground">{dateTime(a.createdAt, region)}</td>
                      <td className="px-4 py-2">{a.payerName ?? "—"}</td>
                      <td className="px-4 py-2">{money(a.chargedMinor, a.currency)} <span className="text-xs text-muted-foreground">via {titleCase(a.provider)}</span></td>
                      <td className="px-4 py-2">
                        {a.status === "SUCCEEDED" ? (
                          <Badge>Paid</Badge>
                        ) : a.status === "FAILED" ? (
                          <span title={a.failureReason ?? undefined}><Badge variant="destructive">Could not start</Badge></span>
                        ) : a.abandoned ? (
                          <Badge variant="secondary">Abandoned</Badge>
                        ) : (
                          <Badge variant="secondary">Awaiting payment</Badge>
                        )}
                        {a.status === "FAILED" && a.failureReason && <div className="mt-1 text-xs text-muted-foreground">{a.failureReason}</div>}
                      </td>
                      <td className="px-4 py-2 font-mono text-xs text-muted-foreground">{a.reference}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {attempts.total > attempts.items.length && (
                <p className="px-4 py-2 text-xs text-muted-foreground">Showing the {attempts.items.length} most recent of {attempts.total}.</p>
              )}
            </CardContent>
          </Card>
        )}

        {/* ONLY THE FAMILY PAYS ONLINE (api fees/payer.ts): the pupil or a linked
            guardian. Staff — principal and school_admin included — never see a
            checkout; money a family hands over at the school is RECORDED below. */}
        {inv.balanceMinor > 0 && inv.status !== "CANCELLED" && payAvailability?.payer === false && (
          <p className="rounded-md border border-border bg-muted/40 px-4 py-3 text-sm text-muted-foreground">
            Online payment is made by the pupil or a parent/guardian linked to them, not by school staff.
            {payable ? " If the family paid at the school, record it as a payment received below." : ""}
          </p>
        )}
        {inv.balanceMinor > 0 && inv.status !== "CANCELLED" && payAvailability?.payer !== false && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Pay online</CardTitle>
              <CardDescription>Pay the outstanding {money(inv.balanceMinor, inv.currency)} by card.</CardDescription>
            </CardHeader>
            <CardContent>
              <PayOnlineButton invoiceId={inv.id} availability={payAvailability} />
              {/* Renders itself only where a rail operates AND is enabled — most
                  of Africa pays school fees from a phone, not a card. */}
              <MobileMoneyButton invoiceId={inv.id} />
            </CardContent>
          </Card>
        )}

        {payable && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Record a payment</CardTitle>
              <CardDescription>
                Outstanding balance: {money(inv.balanceMinor, inv.currency)}
                {recordOnly && " · Every payment you record waits for a second person (the bursar or a finance approver) before it reduces the balance."}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <RecordPaymentForm invoiceId={inv.id} balanceMinor={inv.balanceMinor} currency={inv.currency} />
              {financeSees && (
                <p className="mt-3 text-sm">
                  <Link href={`/fees/students/${inv.studentId}/pay`} className="text-primary hover:underline">
                    Record one payment across this pupil&apos;s invoices →
                  </Link>
                </p>
              )}
            </CardContent>
          </Card>
        )}
      </div>
    </AppShell>
  );
}
