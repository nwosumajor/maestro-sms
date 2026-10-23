import type { FamilyBillsDto, Serialized } from "@sms/types";
import { MODULES } from "@sms/types";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { requireModule } from "@/lib/module-gate";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { Card, CardContent } from "@/components/ui/card";
import { PayBillsForm } from "@/components/fees/PayBillsForm";

export const dynamic = "force-dynamic";

/**
 * PAY SEVERAL BILLS AT ONCE (finance stage 8b): a guardian chooses which of a
 * child's open bills to pay in one card checkout. The family's own children
 * only — the API answers 404 for anybody else's.
 */
export default async function PayBillsPage({ params }: { params: Promise<{ studentId: string }> }) {
  const { studentId } = await params;
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.FEES);
  if (!hasPermission(user.permissions, "fee.read")) redirect("/dashboard");
  const data = await apiGet<Serialized<FamilyBillsDto>>(`/fees/family/${studentId}/bills`);
  if (!data) notFound();
  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="fees" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <PageHeader title={<>Pay {data.studentName}&apos;s bills</>} subtitle={<>Choose the bills to pay in one card payment.</>} />
          <Link href="/fees" className="text-sm text-muted-foreground hover:underline">← Fees</Link>
        </div>
        <Card>
          <CardContent className="pt-6">
            <PayBillsForm studentId={data.studentId} bills={data.bills} max={data.maxPerCheckout} />
          </CardContent>
        </Card>
      </div>
    </AppShell>
  );
}
