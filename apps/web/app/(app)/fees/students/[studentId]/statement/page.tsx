import type { Serialized, StatementDto } from "@sms/types";
import { MODULES, isIsoDay } from "@sms/types";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { requireModule } from "@/lib/module-gate";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { money, regionOf, shortDate } from "@/lib/format";

export const dynamic = "force-dynamic";

/**
 * A PUPIL'S ACCOUNT STATEMENT (finance stage 6d) — for the office, the pupil
 * and their guardians (the API answers 404 to anyone else). One account per
 * currency, never mixed: opening balance, every bill, later charge, credit note,
 * payment, move and cancellation in order with a running balance, and the
 * closing one. Payments awaiting approval and credit held are shown beside the
 * balance, not in it — the same figures as every other screen.
 */
export default async function StatementPage({
  params,
  searchParams,
}: {
  params: { studentId: string };
  searchParams?: Promise<{ from?: string; to?: string }>;
}) {
  const sp = (await searchParams) ?? {};
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.FEES);
  if (!hasPermission(user.permissions, "fee.read")) redirect("/fees");
  const region = regionOf(user);

  // CHECK THE PERIOD BEFORE ASKING. apiGet turns the API's 400 into null, and
  // null below means "no such pupil" — so a period typed backwards answered a
  // family with a 404 about their own child. A bad period is said plainly and
  // the default year is shown instead.
  const bad = [sp.from, sp.to].find((d) => d !== undefined && d !== "" && !isIsoDay(d));
  const periodProblem = bad
    ? `${bad} is not a real day`
    : sp.from && sp.to && sp.from > sp.to
      ? `the period starts (${sp.from}) after it ends (${sp.to})`
      : null;
  const qs = new URLSearchParams();
  if (!periodProblem) {
    if (sp.from) qs.set("from", sp.from);
    if (sp.to) qs.set("to", sp.to);
  }
  const st = await apiGet<Serialized<StatementDto>>(`/students/${params.studentId}/statement?${qs.toString()}`);
  if (!st) notFound();

  const pdf = `/api/sms/students/${params.studentId}/statement.pdf?from=${st.from}&to=${st.to}`;
  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="fees" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <PageHeader title={<>Statement — {st.studentName}</>} subtitle={<>Everything billed and paid, {st.from} to {st.to}.</>} />
          <Link href="/fees" className="text-sm text-muted-foreground hover:underline">
            ← Fees
          </Link>
        </div>

        <form method="get" className="flex flex-wrap items-end gap-3">
          <label className="space-y-1 text-sm">
            <span className="block text-muted-foreground">From</span>
            <input type="date" name="from" defaultValue={st.from} className="h-9 rounded-md border border-input bg-background px-3 text-sm" />
          </label>
          <label className="space-y-1 text-sm">
            <span className="block text-muted-foreground">To</span>
            <input type="date" name="to" defaultValue={st.to} className="h-9 rounded-md border border-input bg-background px-3 text-sm" />
          </label>
          <Button type="submit" variant="outline" size="sm">
            Show
          </Button>
          <a href={pdf} className="text-sm text-primary hover:underline" download>
            Download PDF
          </a>
        </form>

        {periodProblem && (
          <p className="text-sm text-destructive">That period could not be shown — {periodProblem}. Showing the last year instead.</p>
        )}

        {st.currencies.length === 0 && <p className="text-sm text-muted-foreground">Nothing has been billed to {st.studentName}.</p>}

        {st.currencies.map((c) => {
          const m = (n: number) => money(n, c.currency, region.locale);
          return (
            <Card key={c.currency}>
              <CardHeader>
                <CardTitle className="text-base">{c.currency}</CardTitle>
                <CardDescription>
                  Opening {m(c.openingMinor)} · closing <span className="font-medium text-foreground">{m(c.closingMinor)}</span> owed
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3 p-0 pb-4">
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[48rem] text-sm">
                    <thead>
                      <tr className="border-b border-border text-left text-xs text-muted-foreground">
                        <th className="px-6 py-1.5 font-medium">Date</th>
                        <th className="py-1.5 font-medium">Entry</th>
                        <th className="py-1.5 pl-3 font-medium">Purpose</th>
                        <th className="py-1.5 text-right font-medium">Debit (charged)</th>
                        <th className="py-1.5 pl-4 text-right font-medium">Credit (paid)</th>
                        <th className="px-6 py-1.5 text-right font-medium">Balance</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr className="border-b border-border/60">
                        <td className="px-6 py-1.5 text-muted-foreground">{st.from}</td>
                        <td className="py-1.5 text-muted-foreground">Opening balance</td>
                        <td />
                        <td />
                        <td />
                        <td className="px-6 py-1.5 text-right tabular-nums">{m(c.openingMinor)}</td>
                      </tr>
                      {c.lines.map((l, i) => (
                        <tr key={`${l.at}-${i}`} className="border-b border-border/60 last:border-0">
                          <td className="whitespace-nowrap px-6 py-1.5 text-muted-foreground">{shortDate(l.at, region)}</td>
                          <td className="py-1.5">
                            {l.description}
                            {l.receiptNumber && <span className="ml-1 font-mono text-xs text-muted-foreground">{l.receiptNumber}</span>}
                            {l.kind !== "INVOICE" && l.invoiceReference && (
                              <span className="ml-1 text-xs text-muted-foreground">({l.invoiceReference})</span>
                            )}
                          </td>
                          {/* WHAT IT WAS FOR — the bill's purpose, in the same words as the
                              bill, its emails and the PDF (api fees/bill-facts.ts). */}
                          <td className="py-1.5 pl-3 text-xs text-muted-foreground">{l.purpose ?? ""}</td>
                          {/* The two legs apart: a charge is a debit, money off is a credit. */}
                          <td className="py-1.5 text-right tabular-nums">{l.amountMinor > 0 ? m(l.amountMinor) : ""}</td>
                          <td className="py-1.5 pl-4 text-right tabular-nums text-emerald-700 dark:text-emerald-400">{l.amountMinor < 0 ? m(-l.amountMinor) : ""}</td>
                          <td className="px-6 py-1.5 text-right tabular-nums">{m(l.balanceMinor)}</td>
                        </tr>
                      ))}
                      <tr className="border-t border-border font-medium">
                        <td className="px-6 py-1.5" />
                        <td className="py-1.5">Totals for the period</td>
                        <td />
                        <td className="py-1.5 text-right tabular-nums">{m(c.debitsMinor)}</td>
                        <td className="py-1.5 pl-4 text-right tabular-nums">{m(c.creditsMinor)}</td>
                        <td className="px-6 py-1.5 text-right tabular-nums">{m(c.closingMinor)}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                {(c.awaitingApprovalMinor > 0 || c.creditMinor !== 0) && (
                  <div className="space-y-1 px-6 text-xs text-muted-foreground">
                    {c.awaitingApprovalMinor > 0 && <p>{m(c.awaitingApprovalMinor)} recorded and awaiting approval — not yet in the balance.</p>}
                    {c.creditMinor !== 0 && <p>Credit held: {m(c.creditMinor)} — applied automatically to the pupil&rsquo;s next bill.</p>}
                  </div>
                )}
              </CardContent>
            </Card>
          );
        })}
      </div>
    </AppShell>
  );
}
