import type { FeeScheduleDetailDto, FeeScheduleOptionsDto, FeeSchedulePreviewDto, Serialized } from "@sms/types";
import { FEE_SCHEDULE_STATUS_LABELS, MODULES, inFinanceReadScope } from "@sms/types";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { requireModule } from "@/lib/module-gate";
import { AppShell } from "@/components/shell/AppShell";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { dateTime, money, regionOf, shortDate } from "@/lib/format";
import { FeeGenerationRuns, FeeScheduleActions, FeeScheduleDetailsForm, FeeScheduleItems } from "@/components/fees/FeeScheduleEditor";

export const dynamic = "force-dynamic";

export default async function FeeScheduleDetailPage({ params }: { params: { id: string } }) {
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.FEES);
  if (!hasPermission(user.permissions, "fee.read") || !inFinanceReadScope(user.roles)) redirect("/fees");
  const region = regionOf(user);
  const s = await apiGet<Serialized<FeeScheduleDetailDto>>(`/fees/schedules/${params.id}`);
  if (!s) notFound();
  const [preview, options] = await Promise.all([
    // What publishing would do now — for an archived version it would do nothing.
    s.status === "ARCHIVED" ? Promise.resolve(null) : apiGet<Serialized<FeeSchedulePreviewDto>>(`/fees/schedules/${s.id}/preview`),
    s.can.edit ? apiGet<Serialized<FeeScheduleOptionsDto>>("/fees/schedules/options") : Promise.resolve(null),
  ]);
  const m = (minor: number) => money(minor, s.currency, region.locale);

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="fees" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">{s.name} <span className="text-base font-normal text-muted-foreground">v{s.version}</span></h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {s.termName ? `${s.termName}, ${s.sessionName}` : s.sessionName} · bills due {shortDate(s.dueDate, region)} · {s.currency}
            </p>
            {s.description && <p className="mt-1 text-sm">{s.description}</p>}
          </div>
          <div className="flex items-center gap-3">
            <Badge variant={s.status === "PUBLISHED" ? "default" : "secondary"}>{FEE_SCHEDULE_STATUS_LABELS[s.status]}</Badge>
            <Link href="/fees/schedules" className="text-sm text-muted-foreground hover:underline">← Schedules</Link>
          </div>
        </div>

        <Card>
          <CardContent className="space-y-1 pt-6 text-sm text-muted-foreground">
            <p>Drafted by {s.createdByName ?? "—"}.</p>
            {s.submittedAt && <p>Submitted {dateTime(s.submittedAt, region)}{s.approvalState ? ` — approval request ${s.approvalState.replace(/_/g, " ").toLowerCase()}` : ""}.</p>}
            {s.approvedAt && <p>Approved {dateTime(s.approvedAt, region)} by {s.approvedByName ?? "—"}.</p>}
            {s.publishedAt && <p>Published {dateTime(s.publishedAt, region)} by {s.publishedByName ?? "—"} · {s.invoiceCount} live bill(s) from this version.</p>}
            {s.supersedesId && <p>Replaces <Link className="underline" href={`/fees/schedules/${s.supersedesId}`}>the previous version</Link>; pupils already billed under it keep that bill.</p>}
            {s.supersededById && <p>Replaced by <Link className="underline" href={`/fees/schedules/${s.supersededById}`}>a later version</Link>.</p>}
            {s.approvalRequestId && hasPermission(user.permissions, "workflow.read") && (
              <p><Link className="underline" href="/workflows?type=FEE_SCHEDULE_APPROVAL">Open fee schedule approvals</Link></p>
            )}
          </CardContent>
        </Card>

        <FeeScheduleDetailsForm schedule={s} />
        <FeeScheduleActions schedule={s} />

        {preview && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">{s.status === "PUBLISHED" ? "If you bill again now" : "What publishing would do"}</CardTitle>
              <CardDescription>From the school&apos;s records as they are right now.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              <div className="grid gap-3 sm:grid-cols-4">
                <div><div className="text-2xl font-semibold tabular-nums">{preview.toBill}</div><div className="text-muted-foreground">would get a new bill</div></div>
                <div><div className="text-2xl font-semibold tabular-nums">{m(preview.totalMinor)}</div><div className="text-muted-foreground">{preview.discountMinor > 0 ? "in total, after discounts" : "in total"}</div></div>
                <div><div className="text-2xl font-semibold tabular-nums">{preview.alreadyBilled}</div><div className="text-muted-foreground">already billed from this schedule</div></div>
                <div><div className="text-2xl font-semibold tabular-nums">{preview.inScope}</div><div className="text-muted-foreground">of {preview.onRoll} on roll are in scope</div></div>
              </div>
              {preview.discountMinor > 0 && (
                <p className="text-muted-foreground">
                  {m(preview.grossMinor)} before {m(preview.discountMinor)} of approved standing discounts on {preview.discountedPupils} pupil(s)&apos;
                  bills — each shows as its own line. <Link href="/fees/discounts?status=ACTIVE" className="underline">See the discounts</Link>
                </p>
              )}
              {preview.discountNotes.map((n) => (
                <p key={n} className="text-amber-600 dark:text-amber-400">{n}</p>
              ))}
              {preview.previouslyCancelled > 0 && (
                <p className="text-muted-foreground">{preview.previouslyCancelled} pupil(s) had their bill from this version cancelled and will not be billed again automatically.</p>
              )}
              {preview.nothingApplies > 0 && (
                <p className="text-muted-foreground">{preview.nothingApplies} pupil(s) are in scope but no item applies to them.</p>
              )}
              {preview.perItem.length > 0 && (
                <table className="w-full">
                  <thead className="text-left text-xs text-muted-foreground"><tr><th className="py-1 font-medium">Item</th><th className="py-1 text-right font-medium">Pupils</th><th className="py-1 text-right font-medium">Total</th></tr></thead>
                  <tbody>
                    {preview.perItem.map((i) => (
                      <tr key={i.itemId} className="border-t"><td className="py-1">{i.name}</td><td className="py-1 text-right tabular-nums">{i.pupils}</td><td className="py-1 text-right tabular-nums">{m(i.totalMinor)}</td></tr>
                    ))}
                  </tbody>
                </table>
              )}
              {preview.sample.length > 0 && (
                <details>
                  <summary className="cursor-pointer text-xs text-muted-foreground">The first {preview.sample.length} of {preview.toBill} pupils it would bill</summary>
                  <ul className="mt-2 space-y-0.5 text-xs">
                    {preview.sample.map((p) => <li key={p.studentId}>{p.name}{p.className ? ` (${p.className})` : ""} — {m(p.totalMinor)}{p.discountMinor > 0 ? ` (after ${m(p.discountMinor)} discount)` : ""}</li>)}
                  </ul>
                </details>
              )}
            </CardContent>
          </Card>
        )}

        <FeeScheduleItems schedule={s} options={options} />
        <FeeGenerationRuns runs={s.runs} currency={s.currency} />
      </div>
    </AppShell>
  );
}
