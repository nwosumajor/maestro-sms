import type { PaymentDetailDto, PaymentRefundsDto, Serialized } from "@sms/types";
import { MODULES, inFinanceReadScope } from "@sms/types";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { requireModule } from "@/lib/module-gate";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { dateTime, money, regionOf, shortDate, titleCase } from "@/lib/format";
import { ReallocateForm } from "@/components/fees/ReallocateForm";
import { ReceiptVoidForm } from "@/components/fees/ReceiptVoidForm";
import { PaymentEvidencePanel } from "@/components/fees/PaymentEvidencePanel";
import { RefundActions } from "@/components/fees/RefundActions";
import { RefundRequestForm } from "@/components/fees/RefundRequestForm";

export const dynamic = "force-dynamic";

/**
 * One payment, and where its money went (finance stage 5b). A payment is money
 * RECEIVED once; its allocations are where that money was APPLIED — possibly
 * several of the pupil's invoices, possibly moved since. Every row is kept: a
 * move is a reversal naming the row it cancels plus a fresh allocation, so the
 * history reads top to bottom. Moving money is asked for here and decided by a
 * different fee approver under Approvals. The finance read scope only — the
 * page names every invoice of the pupil the payment touches.
 */
export default async function PaymentPage({ params }: { params: { id: string } }) {
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.FEES);
  // The API answers 404 outside the finance read scope — so the page does not ask.
  if (!hasPermission(user.permissions, "fee.read") || !inFinanceReadScope(user.roles)) redirect("/fees");
  const region = regionOf(user);
  const [pay, refunds] = await Promise.all([
    apiGet<Serialized<PaymentDetailDto>>(`/payments/${params.id}`),
    // What may still be refunded and every refund of it (stage 7a).
    apiGet<Serialized<PaymentRefundsDto>>(`/payments/${params.id}/refunds`),
  ]);
  if (!pay) notFound();
  const m = (n: number) => money(n, pay.currency);
  const reversed = new Set(pay.allocations.map((a) => a.reversesId).filter(Boolean));

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="fees" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <PageHeader
            title={<>{titleCase(pay.kind)} of {m(pay.amountMinor)}</>}
            subtitle={
              <>
                {pay.studentName ?? "Pupil"} · {titleCase(pay.method)}
                {pay.reference ? ` · ref ${pay.reference}` : ""} · paid {shortDate(pay.paidAt, region)}
              </>
            }
          />
          <Link href={`/fees/${pay.invoiceId}`} className="text-sm text-muted-foreground hover:underline">
            ← {pay.invoiceReference}
          </Link>
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          <Card>
            <CardHeader>
              <CardDescription>Status</CardDescription>
              <CardTitle className="text-xl">{titleCase(pay.status)}</CardTitle>
            </CardHeader>
          </Card>
          <Card>
            <CardHeader>
              <CardDescription>Recorded by</CardDescription>
              <CardTitle className="text-xl">{pay.recordedByName ?? "—"}</CardTitle>
              <p className="text-xs text-muted-foreground">{dateTime(pay.createdAt, region)}</p>
            </CardHeader>
          </Card>
          <Card>
            <CardHeader>
              <CardDescription>Approved by</CardDescription>
              <CardTitle className="text-xl">{pay.approvedByName ?? (pay.status === "POSTED" ? "Not needed" : "—")}</CardTitle>
            </CardHeader>
          </Card>
        </div>

        {pay.note && <p className="text-sm text-muted-foreground">Note: {pay.note}</p>}

        {(pay.evidence.length > 0 || pay.canAddEvidence) && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Proof of payment</CardTitle>
              <CardDescription>The slip or transfer screenshot behind this payment — what the approver checks it against.</CardDescription>
            </CardHeader>
            <CardContent>
              <PaymentEvidencePanel paymentId={pay.id} evidence={pay.evidence} canAdd={pay.canAddEvidence} />
            </CardContent>
          </Card>
        )}

        {pay.receipts.length > 0 && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Receipt</CardTitle>
              <CardDescription>
                The number and code printed on the receipt. Anyone holding it can check it against the school&rsquo;s own
                record at the link.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-2 text-sm">
              {pay.receipts.map((r) => (
                <div key={r.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                  <span className={r.status === "VOID" ? "text-muted-foreground line-through" : "font-medium"}>{r.number}</span>
                  <span className="font-mono text-xs text-muted-foreground">{r.verificationCode}</span>
                  <span className="text-xs text-muted-foreground">
                    issued {dateTime(r.issuedAt, region)}
                    {r.status === "VOID" && r.voidedAt && <> · voided {dateTime(r.voidedAt, region)}{r.voidReason ? ` — ${r.voidReason}` : ""}</>}
                  </span>
                  <span className="flex gap-3">
                    {r.status === "ISSUED" && (
                      <a href={`/api/sms/payments/${pay.id}/receipt.pdf`} className="text-primary hover:underline" download>
                        Download
                      </a>
                    )}
                    <Link href={r.verifyPath} className="text-muted-foreground hover:underline">
                      Public check
                    </Link>
                  </span>
                </div>
              ))}
              {pay.pendingReceiptVoid && (
                <Alert variant="info">
                  <AlertTitle>
                    {pay.pendingReceiptVoid.reissue ? "Void and reissue" : "Void"} of {pay.pendingReceiptVoid.receiptNumber} — waiting for approval
                  </AlertTitle>
                  <AlertDescription>
                    Asked by {pay.pendingReceiptVoid.requestedByName ?? "a member of staff"} on {dateTime(pay.pendingReceiptVoid.requestedAt, region)}:{" "}
                    {pay.pendingReceiptVoid.reason}. Nothing changes until a fee approver decides it under Approvals.
                  </AlertDescription>
                </Alert>
              )}
              {pay.canRequestReceiptVoid && (
                <details className="pt-2">
                  <summary className="cursor-pointer text-sm text-muted-foreground">Void this receipt…</summary>
                  <div className="pt-3">
                    {pay.receipts
                      .filter((r) => r.status === "ISSUED")
                      .map((r) => (
                        <ReceiptVoidForm key={r.id} receiptId={r.id} number={r.number} />
                      ))}
                  </div>
                </details>
              )}
            </CardContent>
          </Card>
        )}

        {pay.allocationRequest && (
          <Alert variant="info">
            <AlertTitle>Recorded across several invoices — waiting for approval</AlertTitle>
            <AlertDescription>
              Where its money goes is decided when it is approved, against the bills as they are then:{" "}
              {pay.allocationRequest.invoiceIds ? "the invoices chosen, in the order chosen" : "the oldest due first"}
              {pay.allocationRequest.excessToCredit
                ? ", and anything more than they owe is kept as the pupil's credit."
                : ". Anything they no longer owe becomes the pupil's credit."}
            </AlertDescription>
          </Alert>
        )}

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Where the money is now</CardTitle>
            <CardDescription>What this payment counts towards on each invoice, after any moves.</CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {pay.applied.length === 0 ? (
              <p className="px-4 py-3 text-sm text-muted-foreground">
                {pay.status === "POSTED" ? "Nothing applied." : "Nothing is applied until it is approved."}
              </p>
            ) : (
              <table className="w-full text-sm">
                <tbody>
                  {pay.applied.map((a) => (
                    <tr key={a.invoiceId} className="border-b border-border last:border-0">
                      <td className="px-4 py-2.5">
                        <Link href={`/fees/${a.invoiceId}`} className="font-mono hover:underline">{a.invoiceReference}</Link>
                      </td>
                      <td className="px-4 py-2.5"><Badge variant="secondary">{titleCase(a.invoiceStatus)}</Badge></td>
                      <td className="px-4 py-2.5 text-right">{m(a.netMinor)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardContent>
        </Card>

        {pay.allocations.length > 0 && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">History</CardTitle>
              <CardDescription>Every allocation, oldest first. Nothing is edited: a move cancels a row with a minus row naming it.</CardDescription>
            </CardHeader>
            <CardContent className="overflow-x-auto p-0">
              <table className="w-full min-w-[34rem] text-sm">
                <thead className="border-b text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2 font-medium">When</th>
                    <th className="px-4 py-2 font-medium">Invoice</th>
                    <th className="px-4 py-2 font-medium">Amount</th>
                    <th className="px-4 py-2 font-medium">By</th>
                    <th className="px-4 py-2 font-medium">Note</th>
                  </tr>
                </thead>
                <tbody>
                  {pay.allocations.map((a) => (
                    <tr key={a.id} className={`border-b border-border last:border-0 ${reversed.has(a.id) ? "text-muted-foreground line-through" : ""}`}>
                      <td className="whitespace-nowrap px-4 py-2">{dateTime(a.createdAt, region)}</td>
                      <td className="px-4 py-2 font-mono">{a.invoiceReference}</td>
                      <td className={`whitespace-nowrap px-4 py-2 ${a.amountMinor < 0 ? "text-destructive" : ""}`}>{m(a.amountMinor)}</td>
                      <td className="px-4 py-2">{a.allocatedByName ?? "—"}</td>
                      <td className="px-4 py-2 text-muted-foreground">{a.reversesId ? "Reverses an earlier row" : a.reason ?? ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </CardContent>
          </Card>
        )}

        {refunds && (refunds.requests.length > 0 || refunds.canRequest) && (
          <Card id="refunds">
            <CardHeader>
              <CardTitle className="text-base">Refunds</CardTitle>
              <CardDescription>
                {refunds.refundable
                  ? <>
                      {m(refunds.totalRefundableMinor)} can still be refunded.
                      {refunds.inCreditMinor > 0 && ` ${m(refunds.inCreditMinor)} of it is in the pupil's credit and is not refunded from here.`}{" "}
                      An open request holds its amount until it is sent, rejected or cancelled.
                    </>
                  : refunds.notRefundableReason}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {refunds.requests.length > 0 && (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[40rem] text-sm">
                    <thead className="border-b text-left text-xs text-muted-foreground">
                      <tr>
                        <th className="py-2 pr-3 font-medium">Refund</th>
                        <th className="py-2 pr-3 font-medium">Amount</th>
                        <th className="py-2 pr-3 font-medium">Status</th>
                        <th className="py-2 pr-3 font-medium">How</th>
                        <th className="py-2 font-medium" />
                      </tr>
                    </thead>
                    <tbody>
                      {refunds.requests.map((r) => (
                        <tr key={r.id} className="border-b border-border align-top last:border-0">
                          <td className="py-2 pr-3">
                            <span className="font-mono">{r.number}</span>
                            <span className="block text-xs text-muted-foreground">
                              {r.invoiceReference} · asked by {r.requestedByName ?? "—"} {shortDate(r.requestedAt, region)}
                            </span>
                            <span className="block text-xs text-muted-foreground">{r.reason}</span>
                          </td>
                          <td className="whitespace-nowrap py-2 pr-3">{money(r.amountMinor, r.currency)}</td>
                          <td className="py-2 pr-3">
                            <Badge variant={r.status === "FAILED" ? "destructive" : r.status === "PROCESSED" ? "default" : "secondary"}>{titleCase(r.status)}</Badge>
                            {r.failureReason && <span className="block text-xs text-destructive">{r.failureReason}</span>}
                          </td>
                          <td className="py-2 pr-3 text-xs text-muted-foreground">
                            {r.destinationType === "ORIGINAL_METHOD" ? "To the card" : r.maskedDestination ?? "Paid out by the school"}
                            {r.payoutReference && <span className="block">ref {r.payoutReference}</span>}
                          </td>
                          <td className="py-2">
                            <RefundActions refund={r} canProcess={refunds.canProcess} canCancel={refunds.canRequest || refunds.canProcess} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {refunds.canRequest && refunds.totalRefundableMinor > 0 && (
                <RefundRequestForm paymentId={pay.id} currency={refunds.currency} parts={refunds.parts} cardPossible={pay.method === "CARD"} />
              )}
            </CardContent>
          </Card>
        )}

        {pay.pendingReallocation && (
          <Alert variant="info">
            <AlertTitle>A move is waiting for a fee approver</AlertTitle>
            <AlertDescription>
              {pay.pendingReallocation.summary}
              {pay.pendingReallocation.requestedByName ? ` — asked by ${pay.pendingReallocation.requestedByName}` : ""}. Decide it under{" "}
              <Link href="/workflows" className="underline">Approvals</Link>.
            </AlertDescription>
          </Alert>
        )}

        {pay.canRequestMove && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Move some of this payment to another invoice</CardTitle>
              <CardDescription>
                For money applied to the wrong bill. Only between this pupil&apos;s invoices in {pay.currency}; a fee approver other
                than you approves it, and the family is told.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <ReallocateForm
                paymentId={pay.id}
                currency={pay.currency}
                sources={pay.applied.filter((a) => a.movableMinor > 0).map((a) => ({ invoiceId: a.invoiceId, reference: a.invoiceReference, amountMinor: a.movableMinor }))}
                targets={pay.moveTargets.map((t) => ({ invoiceId: t.invoiceId, reference: t.reference, amountMinor: t.outstandingMinor }))}
              />
            </CardContent>
          </Card>
        )}
      </div>
    </AppShell>
  );
}
