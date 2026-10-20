import type { InvoiceListItemDto, InvoiceSummaryDto, PupilFeeSummaryDto, Serialized } from "@sms/types";
import { hasPermission } from "@/lib/permissions";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { AppShell } from "@/components/shell/AppShell";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { FeesAdmin } from "@/components/fees/FeesAdmin";
import { PendingPayments, type PendingPage } from "@/components/fees/PendingPayments";
import { InvoiceBrowser } from "@/components/fees/InvoiceBrowser";
import { PageHeader } from "@/components/shell/PageHeader";
import { requireModule } from "@/lib/module-gate";
import { MODULES, inFinanceReadScope } from "@sms/types";
import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PupilFeeFigures } from "@/components/fees/PupilFeeFigures";
import { regionOf } from "@/lib/format";

export const dynamic = "force-dynamic";

type InvoiceRow = Serialized<InvoiceListItemDto>;

export default async function FeesPage({
  searchParams,
}: {
  searchParams?: Promise<{ pendingPage?: string }>;
}) {
  // The approver queue's page rides the URL, so a deep page can be linked.
  const sp = (await searchParams) ?? {};
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.FEES);
  // /invoices and /invoices/summary both require fee.read; without this the
  // page loaded for roles that hold none of it and asked twice anyway.
  if (!hasPermission(user.permissions, "fee.read")) redirect("/dashboard");

  // A family reads each child's money at a glance (finance 8a); the finance
  // office reads the school's, below.
  const family = !inFinanceReadScope(user.roles);
  const [page, summary, children] = await Promise.all([
    apiGet<{ items: InvoiceRow[]; nextCursor: string | null }>("/invoices"),
    // The office reads the school's headline; a family reads its per-child cards
    // instead — showing both put two "outstanding" figures on one page (the
    // headline counts money awaiting approval as owed; a family's card, rightly,
    // does not), and it was one more aggregate per load for nothing.
    family ? Promise.resolve(null) : apiGet<Serialized<InvoiceSummaryDto>>("/invoices/summary"),
    family ? apiGet<Serialized<PupilFeeSummaryDto>[]>("/fees/family-summary") : Promise.resolve(null),
  ]);
  const region = regionOf(user);
  const canManage = hasPermission(user.permissions, "fee.manage");
  const canApprove = hasPermission(user.permissions, "fee.approve");
  const [students, feeItems] = canManage
    ? await Promise.all([
        // Finance-scoped: `/students` needs class.read, which the accountant and
        // bursar do not hold — the form was hidden from exactly its users.
        apiGet<{ id: string; name: string }[]>("/fees/pupils"),
        apiGet<{ id: string; name: string; amountMinor: number; currency: string }[]>("/fees/items"),
      ])
    : [null, null];
  const pendingPage = Number(sp.pendingPage) > 0 ? Number(sp.pendingPage) : 1;
  const pending = canApprove
    ? await apiGet<PendingPage>(`/fees/payments/pending${pendingPage > 1 ? `?page=${pendingPage}` : ""}`)
    : null;

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="fees" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <PageHeader title={<>Fees &amp; Billing</>} subtitle={<>{inFinanceReadScope(user.roles)
                ? "All invoices in your school. Open one to see or record a payment."
                : "Invoices for your family. Open one to see the balance and payment history."}</>} />
          {/* A pupil's own account statement; a parent's are per child on /family. */}
          {!inFinanceReadScope(user.roles) && user.roles.includes("student") && (
            <Link href={`/fees/students/${user.id}/statement`} className="text-sm text-primary hover:underline">
              Your statement →
            </Link>
          )}
          {!inFinanceReadScope(user.roles) && user.roles.includes("parent") && (
            <Link href="/family" className="text-sm text-primary hover:underline">
              Statements, by child →
            </Link>
          )}
          {!inFinanceReadScope(user.roles) && (
            <Link href="/fees/queries" className="text-sm text-primary hover:underline">
              Your questions about fees →
            </Link>
          )}
          {/* Every role that sees the whole school's billing sees its reports —
              the board and the auditor had the scope and no route to them. */}
          {inFinanceReadScope(user.roles) && (
            <div className="flex flex-wrap gap-4">
              <Link href="/fees/cashier" className="text-sm text-muted-foreground hover:underline">
                Cash desk →
              </Link>
              <Link href="/fees/refunds" className="text-sm text-muted-foreground hover:underline">
                Refunds →
              </Link>
              <Link href="/fees/queries" className="text-sm text-muted-foreground hover:underline">
                Family questions →
              </Link>
              {hasPermission(user.permissions, "fee.reconcile.read") && (
                <>
                  <Link href="/fees/settlements" className="text-sm text-muted-foreground hover:underline">
                    Settlements →
                  </Link>
                  <Link href="/fees/reconciliation" className="text-sm text-muted-foreground hover:underline">
                    Reconciliation →
                  </Link>
                </>
              )}
              <Link href="/fees/schedules" className="text-sm text-muted-foreground hover:underline">
                Fee schedules →
              </Link>
              <Link href="/fees/discounts" className="text-sm text-muted-foreground hover:underline">
                Discounts →
              </Link>
              <Link href="/fees/reports" className="text-sm text-muted-foreground hover:underline">
                Finance reports →
              </Link>
            </div>
          )}
        </div>

        {children && children.length > 0 && (
          <div className="grid gap-4 sm:grid-cols-2">
            {children.map((c) => (
              <Card key={c.studentId}>
                <CardHeader className="pb-2">
                  <CardTitle className="text-base">{c.studentName}</CardTitle>
                </CardHeader>
                <CardContent className="space-y-2">
                  <PupilFeeFigures currencies={c.currencies} region={region} />
                  <p className="text-xs text-muted-foreground">
                    &ldquo;Paid lately&rdquo; is the last {c.paidWindowDays} days.{" "}
                    <Link href={`/fees/students/${c.studentId}/statement`} className="text-primary hover:underline">Full statement →</Link>
                    {c.currencies.some((x) => x.outstandingMinor > 0) && (
                      <>
                        {" "}
                        <Link href={`/fees/students/${c.studentId}/checkout`} className="text-primary hover:underline">Pay bills →</Link>
                      </>
                    )}
                  </p>
                </CardContent>
              </Card>
            ))}
          </div>
        )}

        {canApprove && pending && pending.total > 0 && <PendingPayments page={pending} />}

        {canManage && students && (
          <FeesAdmin students={students} items={feeItems ?? []} />
        )}

        {page === null ? (
          <Alert variant="info">
            <AlertTitle>No access</AlertTitle>
            <AlertDescription>Your role does not include <code>fee.read</code>.</AlertDescription>
          </Alert>
        ) : (
          <InvoiceBrowser
            initial={page.items ?? []}
            initialCursor={page.nextCursor ?? null}
            summary={summary}
            canManage={canManage}
          />
        )}
      </div>
    </AppShell>
  );
}
