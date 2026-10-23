import type { Serialized, SettlementHoldPageDto } from "@sms/types";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { dateTime, regionOf } from "@/lib/format";
import { ResolveHoldForm } from "@/components/operator/ResolveHoldForm";

export const dynamic = "force-dynamic";

const WHY: Record<string, string> = {
  FOREIGN_LINES: "It contains charges that belong to a different school than the one it was paid to.",
  UNKNOWN_SUBACCOUNT: "It was paid to a Paystack subaccount that is no school's.",
  MIXED_CURRENCY: "Its charges are in more than one currency.",
};

/**
 * HELD SETTLEMENTS (finance stage 7c): Paystack settlements the daily pull
 * refused to record. Platform operator only — a held settlement may name other
 * schools' charges, which is usually why it was held. Oldest first; resolved
 * ones are kept for the record.
 */
export default async function SettlementHoldsPage({ searchParams }: { searchParams?: Promise<{ resolved?: string; page?: string }> }) {
  const sp = (await searchParams) ?? {};
  const session = await auth();
  const user = session!.user;
  if (!hasPermission(user.permissions, "fee.reconcile.run")) redirect("/operator");
  const region = regionOf(user);
  const resolved = sp.resolved === "1";
  const page = /^[1-9]\d{0,5}$/.test(sp.page ?? "") ? Number(sp.page) : 1;
  const qs = new URLSearchParams({ ...(resolved ? { resolved: "1" } : {}), page: String(page) });
  const data = await apiGet<Serialized<SettlementHoldPageDto>>(`/operator/settlement-holds?${qs.toString()}`);
  const holds = data?.items ?? null;
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const pageHref = (n: number) => `/operator/settlement-holds?${new URLSearchParams({ ...(resolved ? { resolved: "1" } : {}), page: String(n) }).toString()}`;

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="operator" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <PageHeader
            title={<>Held settlements</>}
            subtitle={<>Paystack settlements the daily pull would not record for any school, because they did not add up to one school&apos;s money.</>}
          />
          <Link href="/operator" className={buttonVariants({ variant: "outline", size: "sm" })}>← Operator console</Link>
        </div>
        <nav className="flex gap-3 text-sm">
          <Link href="/operator/settlement-holds" className={!resolved ? "font-semibold" : "text-muted-foreground hover:underline"}>Open</Link>
          <Link href="/operator/settlement-holds?resolved=1" className={resolved ? "font-semibold" : "text-muted-foreground hover:underline"}>Resolved</Link>
        </nav>
        {data && data.total > 0 && (
          <p className="text-sm text-muted-foreground">
            {data.total} {resolved ? "resolved" : "held"} · page {data.page} of {pages}
          </p>
        )}
        {!holds ? (
          <p className="text-sm text-muted-foreground">The holds could not be loaded — try again in a moment.</p>
        ) : holds.length === 0 ? (
          <p className="text-sm text-muted-foreground">{resolved ? "Nothing resolved yet." : "Nothing is held. Every pulled settlement added up to one school's money."}</p>
        ) : (
          holds.map((h) => (
            <Card key={h.id}>
              <CardHeader>
                <CardTitle className="text-base">
                  {h.provider.toLowerCase()} settlement <span className="font-mono">{h.providerSettlementId}</span>
                </CardTitle>
                <CardDescription>
                  {WHY[h.reason] ?? h.reason} Paid to: {h.schoolName ?? "no school"} · held {dateTime(h.createdAt, region)}
                  {h.resolvedAt && <> · resolved {dateTime(h.resolvedAt, region)}</>}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <pre className="max-h-48 overflow-auto rounded-md bg-muted p-3 text-xs">{JSON.stringify(h.detail, null, 2)}</pre>
                {!h.resolvedAt && <ResolveHoldForm holdId={h.id} />}
              </CardContent>
            </Card>
          ))
        )}
        {pages > 1 && (
          <nav className="flex gap-3 text-sm">
            {page > 1 && <Link href={pageHref(page - 1)} className="hover:underline">← Previous</Link>}
            {page < pages && <Link href={pageHref(page + 1)} className="hover:underline">Next →</Link>}
          </nav>
        )}
      </div>
    </AppShell>
  );
}
