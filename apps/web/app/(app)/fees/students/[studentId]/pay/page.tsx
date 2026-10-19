import type { Serialized, StudentOpenInvoicesDto } from "@sms/types";
import { MODULES, inFinanceReadScope } from "@sms/types";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { requireModule } from "@/lib/module-gate";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { RecordAcrossForm } from "@/components/fees/RecordAcrossForm";

export const dynamic = "force-dynamic";

/**
 * ONE payment across a pupil's invoices (finance stage 5b) — the parent at the
 * desk paying for the whole term in one transfer. The form previews where the
 * money goes by the same rule the server applies (oldest due first, or the
 * invoices ticked, in the order ticked), and any excess becomes the pupil's
 * credit only when the recorder says so. The finance office only: a cashier's
 * payment waits for a second person, exactly as on an invoice.
 */
export default async function PayAcrossPage({ params }: { params: { studentId: string } }) {
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.FEES);
  const canRecord = hasPermission(user.permissions, "fee.manage") || hasPermission(user.permissions, "fee.payment.record");
  // The API answers 404 outside the finance read scope — so the page does not ask.
  if (!canRecord || !inFinanceReadScope(user.roles)) redirect("/fees");
  const recordOnly = !hasPermission(user.permissions, "fee.manage");
  const open = await apiGet<Serialized<StudentOpenInvoicesDto>>(`/students/${params.studentId}/open-invoices`);
  if (!open) notFound();

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="fees" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <PageHeader
            title={<>Record a payment for {open.studentName}</>}
            subtitle={
              <>
                One payment, spread over this pupil&apos;s open invoices.
                {recordOnly && " Every payment you record waits for a second person before it reduces a balance."}
              </>
            }
          />
          <div className="flex flex-wrap gap-4">
            <Link href={`/fees/students/${params.studentId}/statement`} className="text-sm text-muted-foreground hover:underline">
              Statement →
            </Link>
            <Link href="/fees" className="text-sm text-muted-foreground hover:underline">← Fees</Link>
          </div>
        </div>
        <RecordAcrossForm data={open} />
      </div>
    </AppShell>
  );
}
