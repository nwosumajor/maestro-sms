import type { RefundQueuePageDto, Serialized } from "@sms/types";
import { MODULES, REFUND_STATUSES, inFinanceReadScope } from "@sms/types";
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
import { money, regionOf, shortDate, titleCase } from "@/lib/format";
import { RefundActions } from "@/components/fees/RefundActions";

export const dynamic = "force-dynamic";

/** What each status is waiting on, in the words on the tab. */
const TAB: Record<string, { label: string; blurb: string }> = {
  REQUESTED: { label: "Awaiting approval", blurb: "Waiting for a fee approver other than the person who asked — decided under Approvals." },
  APPROVED: { label: "To send", blurb: "Approved and not yet sent. Paid out by the school: record how and the reference. To the card: send it." },
  PROCESSING: { label: "With the card provider", blurb: "Sent to the card provider. Checked hourly until it is processed or fails — never pay one of these by hand." },
  FAILED: { label: "Failed", blurb: "Nothing was refunded. Send it again, or cancel it to release what it holds." },
  PROCESSED: { label: "Sent", blurb: "Money returned and recorded — newest first." },
  REJECTED: { label: "Rejected", blurb: "Not approved — newest first." },
  CANCELLED: { label: "Cancelled", blurb: "Stopped before the money went — newest first." },
};

/**
 * THE REFUNDS QUEUE (finance stage 7a). Money a family is waiting for, one
 * status at a time and OLDEST FIRST — the oldest has waited longest — with a
 * count on every tab that the page below it cannot narrow. Finished statuses
 * are a record and read newest first.
 */
export default async function RefundsPage({ searchParams }: { searchParams?: Promise<{ status?: string; page?: string }> }) {
  const sp = (await searchParams) ?? {};
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.FEES);
  // The API answers 404 outside the finance read scope — so the page does not ask.
  if (!hasPermission(user.permissions, "fee.read") || !inFinanceReadScope(user.roles)) redirect("/fees");
  const region = regionOf(user);
  const status = sp.status && (REFUND_STATUSES as readonly string[]).includes(sp.status) ? sp.status : "APPROVED";
  const page = Math.max(1, Number(sp.page) || 1);
  const q = await apiGet<Serialized<RefundQueuePageDto>>(`/fees/refunds?status=${status}&page=${page}`);
  const canProcess = hasPermission(user.permissions, "fee.refund.process");
  const canCancel = canProcess || hasPermission(user.permissions, "fee.refund.request");
  const pages = q ? Math.max(1, Math.ceil(q.total / q.pageSize)) : 1;

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="fees" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <PageHeader title={<>Refunds</>} subtitle={<>Money going back to families — asked for on a payment, approved by a second person, recorded when it is sent.</>} />
          <Link href="/fees" className="text-sm text-muted-foreground hover:underline">
            ← Fees
          </Link>
        </div>

        <nav className="flex flex-wrap gap-2" aria-label="Refund status">
          {REFUND_STATUSES.map((s) => (
            <Link
              key={s}
              href={`/fees/refunds?status=${s}`}
              className={`rounded-md border px-3 py-1.5 text-sm ${s === status ? "border-primary bg-primary/10 font-medium" : "border-border text-muted-foreground hover:bg-muted"}`}
            >
              {TAB[s].label} <span className="tabular-nums">({q?.counts[s] ?? 0})</span>
            </Link>
          ))}
        </nav>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">{TAB[status].label}</CardTitle>
            <CardDescription>{TAB[status].blurb}</CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {!q ? (
              <p className="px-6 pb-6 text-sm text-muted-foreground">The refunds could not be loaded — try again in a moment.</p>
            ) : q.items.length === 0 ? (
              <p className="px-6 pb-6 text-sm text-muted-foreground">None.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[46rem] text-sm">
                  <thead className="border-b text-left text-xs text-muted-foreground">
                    <tr>
                      <th className="px-6 py-2 font-medium">Refund</th>
                      <th className="py-2 pr-3 font-medium">Pupil</th>
                      <th className="py-2 pr-3 font-medium">Amount</th>
                      <th className="py-2 pr-3 font-medium">Asked</th>
                      <th className="px-6 py-2 font-medium" />
                    </tr>
                  </thead>
                  <tbody>
                    {q.items.map((r) => (
                      <tr key={r.id} className="border-b border-border align-top last:border-0">
                        <td className="px-6 py-2.5">
                          <Link href={`/fees/payments/${r.paymentId}#refunds`} className="font-mono hover:underline">
                            {r.number}
                          </Link>
                          <span className="block text-xs text-muted-foreground">
                            {r.invoiceReference} · {r.destinationType === "ORIGINAL_METHOD" ? "to the card" : r.maskedDestination ?? "paid out by the school"}
                          </span>
                          {r.failureReason && <span className="block text-xs text-destructive">{r.failureReason}</span>}
                        </td>
                        <td className="py-2.5 pr-3">{r.studentName}</td>
                        <td className="whitespace-nowrap py-2.5 pr-3">{money(r.amountMinor, r.currency)}</td>
                        <td className="whitespace-nowrap py-2.5 pr-3 text-muted-foreground">
                          {shortDate(r.requestedAt, region)}
                          <span className="block text-xs">{r.requestedByName ?? "—"}</span>
                          {r.status !== "REQUESTED" && r.decidedByName && <span className="block text-xs">decided by {r.decidedByName}</span>}
                        </td>
                        <td className="px-6 py-2.5">
                          {r.status === "PROCESSED" ? (
                            <Badge variant="default">{titleCase(r.payoutMethod ?? "sent")}{r.payoutReference ? ` · ${r.payoutReference}` : ""}</Badge>
                          ) : (
                            <RefundActions refund={r} canProcess={canProcess} canCancel={canCancel} />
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

        {q && pages > 1 && (
          <div className="flex items-center gap-3 text-sm">
            {page > 1 && <Link href={`/fees/refunds?status=${status}&page=${page - 1}`} className="hover:underline">← Previous</Link>}
            <span className="text-muted-foreground">
              Page {page} of {pages} · {q.total} in all
            </span>
            {page < pages && <Link href={`/fees/refunds?status=${status}&page=${page + 1}`} className="hover:underline">Next →</Link>}
          </div>
        )}
      </div>
    </AppShell>
  );
}
