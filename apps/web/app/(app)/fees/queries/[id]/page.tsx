import type { FeeQueryDetailDto, Serialized } from "@sms/types";
import { FEE_QUERY_CATEGORY_LABELS, MODULES } from "@sms/types";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { requireModule } from "@/lib/module-gate";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { Card, CardContent } from "@/components/ui/card";
import { dateTime, regionOf } from "@/lib/format";
import { FeeQueryReply } from "@/components/fees/FeeQueryReply";

export const dynamic = "force-dynamic";

/** ONE fee question and its thread (finance stage 8c). */
export default async function FeeQueryPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.FEES);
  if (!hasPermission(user.permissions, "fee.read")) redirect("/dashboard");
  const region = regionOf(user);
  const d = await apiGet<Serialized<FeeQueryDetailDto>>(`/fees/queries/${id}`);
  if (!d) notFound();
  const q = d.query;
  const canSpeak = q.status !== "CLOSED" && (d.isFamily || d.canAnswer);
  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="fees" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <PageHeader
            title={<>{q.number}: {FEE_QUERY_CATEGORY_LABELS[q.category as keyof typeof FEE_QUERY_CATEGORY_LABELS] ?? q.category}</>}
            subtitle={<>
              {q.studentName}
              {q.invoiceId ? <> · <Link href={`/fees/${q.invoiceId}`} className="hover:underline">{q.invoiceReference ?? "the bill"}</Link></> : null}
              {` · raised ${dateTime(q.createdAt, region)}`}
              {q.status === "CLOSED" && q.closedAt ? ` · closed ${dateTime(q.closedAt, region)}` : ""}
            </>}
          />
          <Link href="/fees/queries" className="text-sm text-muted-foreground hover:underline">← Questions</Link>
        </div>
        <Card>
          <CardContent className="space-y-4 pt-6">
            {d.messages.map((m) => (
              <div key={m.id} className={`rounded-md border px-4 py-3 ${m.fromFamily ? "border-border" : "border-primary/40 bg-primary/5"}`}>
                <p className="text-xs text-muted-foreground">
                  {m.fromFamily ? (m.authorName ?? "The family") : m.authorName ? `${m.authorName}, for the school` : "The school"} · {dateTime(m.createdAt, region)}
                </p>
                <p className="mt-1 whitespace-pre-wrap text-sm">{m.body}</p>
              </div>
            ))}
            {q.messageCount > d.messages.length && <p className="text-xs text-muted-foreground">Showing the latest {d.messages.length} of {q.messageCount} messages.</p>}
          </CardContent>
        </Card>
        {canSpeak ? (
          <Card>
            <CardContent className="pt-6">
              <FeeQueryReply queryId={q.id} asSchool={!d.isFamily} />
            </CardContent>
          </Card>
        ) : (
          <p className="text-sm text-muted-foreground">
            {q.status === "CLOSED" ? "This question is closed. Raise a new one from the bill if something else is wrong." : "Answering needs the finance office's permission (fee.manage)."}
          </p>
        )}
      </div>
    </AppShell>
  );
}
