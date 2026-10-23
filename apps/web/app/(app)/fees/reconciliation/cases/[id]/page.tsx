import type { ReconAssigneeDto, ReconCaseDetailDto, Serialized } from "@sms/types";
import { MODULES, RECON_CASE_TYPE_LABELS, RECON_RESOLUTION_LABELS, inFinanceReadScope } from "@sms/types";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { requireModule } from "@/lib/module-gate";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { dateTime, money, regionOf, shortDate } from "@/lib/format";
import { ReconCaseActions } from "@/components/fees/ReconCaseActions";

export const dynamic = "force-dynamic";

/**
 * ONE RECONCILIATION CASE (finance stage 7d): what the provider paid, what we
 * expected, the money at issue — fixed when the case opened — and who owns it,
 * with the controls to close it or ask for a write-off while it is open.
 */
export default async function ReconCasePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.FEES);
  if (!hasPermission(user.permissions, "fee.reconcile.read") || !inFinanceReadScope(user.roles)) redirect("/fees");
  const region = regionOf(user);
  const canManage = hasPermission(user.permissions, "fee.reconcile.manage");
  const [d, assignees] = await Promise.all([
    apiGet<Serialized<ReconCaseDetailDto>>(`/fees/reconciliation/cases/${id}`),
    // Asked only of those who can assign — anybody else would be refused.
    canManage ? apiGet<Serialized<ReconAssigneeDto>[]>("/fees/reconciliation/assignees") : Promise.resolve(null),
  ]);
  if (!d) notFound();
  const c = d.case;
  const m = (minor: number) => money(minor, c.currency, region.locale);
  const open = c.status === "OPEN" || c.status === "ASSIGNED";

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="fees" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <PageHeader
            title={<>Case {c.number}</>}
            subtitle={<>{RECON_CASE_TYPE_LABELS[c.type as keyof typeof RECON_CASE_TYPE_LABELS] ?? c.type} · <strong>{m(c.differenceMinor)}</strong> at issue · opened {dateTime(c.createdAt, region)}</>}
          />
          <Link href="/fees/reconciliation" className="text-sm text-muted-foreground hover:underline">← Reconciliation</Link>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">What was found</CardTitle>
            <CardDescription>{c.reason}</CardDescription>
          </CardHeader>
          <CardContent>
            <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
              <div><dt className="text-xs text-muted-foreground">We expected</dt><dd className="tabular-nums">{c.expectedMinor === null ? "—" : m(c.expectedMinor)}</dd></div>
              <div><dt className="text-xs text-muted-foreground">The provider settled</dt><dd className="tabular-nums">{c.type === "UNSETTLED" ? "Nothing yet" : m(c.actualMinor)}</dd></div>
              {d.line && (
                <div>
                  <dt className="text-xs text-muted-foreground">Settlement</dt>
                  <dd>
                    {c.settlementId ? <Link href={`/fees/settlements/${c.settlementId}`} className="font-mono hover:underline">{d.line.providerSettlementId}</Link> : d.line.providerSettlementId}
                    <span className="text-muted-foreground"> · {d.line.provider.toLowerCase().replace(/_/g, " ")}{c.settledOn ? ` · ${shortDate(c.settledOn, region)}` : ""} · fee {m(d.line.feeMinor)}</span>
                  </dd>
                </div>
              )}
              <div><dt className="text-xs text-muted-foreground">Reference</dt><dd className="font-mono text-xs">{c.reference ?? "—"}</dd></div>
              {c.paymentId && (
                <div>
                  <dt className="text-xs text-muted-foreground">Our payment</dt>
                  <dd>
                    <Link href={`/fees/payments/${c.paymentId}`} className="hover:underline">{c.invoiceReference ?? "Open"}</Link>
                    {c.studentName && <span className="text-muted-foreground"> · {c.studentName}</span>}
                  </dd>
                </div>
              )}
            </dl>
            <p className="mt-4 text-xs text-muted-foreground">These figures were fixed when the case opened and never change; correcting the books is done on the payment itself, and the case closes when the settlement is matched again.</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">{open ? "Who has it" : "How it ended"}</CardTitle>
            <CardDescription>
              {open
                ? c.assignedToName
                  ? <>{c.assignedToName}, since {c.assignedAt ? dateTime(c.assignedAt, region) : "—"} · open {c.ageDays} day{c.ageDays === 1 ? "" : "s"}</>
                  : <>Nobody yet · open {c.ageDays} day{c.ageDays === 1 ? "" : "s"}</>
                : <>{RECON_RESOLUTION_LABELS[c.resolution as keyof typeof RECON_RESOLUTION_LABELS] ?? c.resolution} · {c.resolvedByName ?? "—"}, {c.resolvedAt ? dateTime(c.resolvedAt, region) : "—"}</>}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {!open ? (
              <p className="text-sm">{c.resolutionNote}</p>
            ) : canManage && d.canManage ? (
              assignees ? (
                <ReconCaseActions caseId={c.id} assignedToId={c.assignedToId} writeOffPending={c.writeOffPending} closeNeedsApprover={c.closeNeedsApprover} assignees={assignees} me={user.id} />
              ) : (
                <p className="text-sm text-muted-foreground">The people who can take it could not be loaded — try again in a moment.</p>
              )
            ) : (
              <p className="text-sm text-muted-foreground">
                {c.writeOffPending ? "A write-off is awaiting a fee approver." : "Working a case needs the reconciliation permission (fee.reconcile.manage)."}
              </p>
            )}
          </CardContent>
        </Card>
      </div>
    </AppShell>
  );
}
