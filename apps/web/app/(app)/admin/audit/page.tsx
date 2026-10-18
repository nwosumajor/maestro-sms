import type { AuditLogPageDto, Serialized } from "@sms/types";
import { hasPermission } from "@/lib/permissions";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { AppShell } from "@/components/shell/AppShell";
import { AuditLog, AuditActorPicker } from "@/components/security/AuditLog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageHeader } from "@/components/shell/PageHeader";

export const dynamic = "force-dynamic";

type AuditPage = Serialized<AuditLogPageDto>;
type Filters = { from?: string; to?: string; actorId?: string; actorName?: string; action?: string; entity?: string; entityId?: string };

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The school's audit log: every mutation and sensitive access, newest first,
 * filterable by the SCHOOL's days, by person, by action, by record type and by
 * one record's whole history. The URL is the filter, so a query can be
 * bookmarked or sent to a colleague, and "Load more" pages back with it.
 */
export default async function AuditPage({ searchParams }: { searchParams: Filters }) {
  const session = await auth();
  const user = session!.user;
  if (!hasPermission(user.permissions, "security.audit.read")) redirect("/dashboard");

  // Only well-formed values reach the API; a mangled bookmark shows the
  // unfiltered log rather than an error page.
  const f: Filters = {
    from: DAY.test(searchParams.from ?? "") ? searchParams.from : undefined,
    to: DAY.test(searchParams.to ?? "") ? searchParams.to : undefined,
    actorId: UUID.test(searchParams.actorId ?? "") ? searchParams.actorId : undefined,
    action: searchParams.action?.trim().slice(0, 100) || undefined,
    entity: searchParams.entity?.trim().slice(0, 100) || undefined,
    entityId: searchParams.entityId?.trim().slice(0, 100) || undefined,
  };
  const qs = new URLSearchParams();
  for (const k of ["from", "to", "actorId", "action", "entity", "entityId"] as const) if (f[k]) qs.set(k, f[k]!);
  const query = qs.toString();
  const page = await apiGet<AuditPage>(`/security/audit${query ? `?${query}` : ""}`);
  const actorName = f.actorId ? (searchParams.actorName?.slice(0, 120) || page?.entries[0]?.actorName || "the chosen person") : null;
  const filtered = query.length > 0;
  const keep = (over: Partial<Filters>) => {
    const q = new URLSearchParams(qs);
    for (const [k, v] of Object.entries(over)) (v ? q.set(k, v) : q.delete(k));
    return `/admin/audit${q.size ? `?${q}` : ""}`;
  };

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="admin" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex items-center justify-between">
          <PageHeader
            title={<>Audit log</>}
            subtitle={<>Every change and sensitive access in your school, newest first — append-only. Dates are your school&apos;s days.</>}
          />
          <Link href="/admin" className="text-sm text-muted-foreground hover:underline">← Admin</Link>
        </div>

        <Card>
          <CardContent className="pt-6">
            {/* A plain GET form: the URL is the filter. */}
            <form action="/admin/audit" className="flex flex-wrap items-end gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="au-from">From</Label>
                <Input id="au-from" name="from" type="date" defaultValue={f.from} className="w-40" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="au-to">To</Label>
                <Input id="au-to" name="to" type="date" defaultValue={f.to} className="w-40" />
              </div>
              <AuditActorPicker actorId={f.actorId ?? null} actorName={actorName} />
              <div className="space-y-1.5">
                <Label htmlFor="au-action">Action contains</Label>
                <Input id="au-action" name="action" defaultValue={f.action} placeholder="e.g. fee.invoice" className="w-44" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="au-entity">Record type</Label>
                <Input id="au-entity" name="entity" defaultValue={f.entity} placeholder="e.g. invoice" className="w-36" />
              </div>
              {f.entityId && <input type="hidden" name="entityId" value={f.entityId} />}
              <Button type="submit" size="sm">Filter</Button>
              {filtered && <Link href="/admin/audit" className="pb-2 text-sm text-muted-foreground hover:underline">Clear all</Link>}
            </form>
            {f.entityId && (
              <p className="mt-3 text-sm">
                Showing the history of one record: <code>{f.entity ?? "record"}</code> <code className="text-xs">{f.entityId}</code>{" "}
                <Link href={keep({ entityId: undefined })} className="text-muted-foreground underline">show all {f.entity ?? "records"}</Link>
              </p>
            )}
            <div className="mt-3 flex flex-wrap gap-2 text-sm">
              <span className="text-muted-foreground">Quick filters:</span>
              {/* `auth.` covers sign-ins, failed attempts and lockouts (#187). */}
              {["auth.", "security.", "medical", "fee.", "document.", "attendance."].map((a) => (
                <Link key={a} href={keep({ action: a })} className="rounded-md border border-border px-2 py-0.5 text-muted-foreground hover:bg-accent">{a}</Link>
              ))}
            </div>
          </CardContent>
        </Card>

        {page === null ? (
          <Alert variant="info"><AlertTitle>Could not load the audit log</AlertTitle><AlertDescription>Reload the page; if it persists, check a date is not after the other.</AlertDescription></Alert>
        ) : page.entries.length === 0 ? (
          <Alert variant="info"><AlertTitle>No entries</AlertTitle><AlertDescription>{filtered ? "Nothing matches these filters." : "Nothing has been recorded yet."}</AlertDescription></Alert>
        ) : (
          <AuditLog initial={page.entries} nextCursor={page.nextCursor} query={query} />
        )}
      </div>
    </AppShell>
  );
}
