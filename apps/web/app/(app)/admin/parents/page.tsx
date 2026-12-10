import type { ParentImportBatchDto, IdNameDto, Serialized } from "@sms/types";
import { hasPermission } from "@/lib/permissions";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { AppShell } from "@/components/shell/AppShell";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { ParentOnboard } from "@/components/admin/ParentOnboard";
import { PageHeader } from "@/components/shell/PageHeader";

export const dynamic = "force-dynamic";

export default async function ParentsPage() {
  const session = await auth();
  const user = session!.user;
  // Two halves of one maker-checker: staff who STAGE (parent.import) and the
  // seniors who APPROVE (parent.import.approve). Either may open the page.
  const canStage = hasPermission(user.permissions, "parent.import");
  const canApprove = hasPermission(user.permissions, "parent.import.approve");
  if (!canStage && !canApprove) redirect("/dashboard");
  const [batches, students] = await Promise.all([
    apiGet<Serialized<ParentImportBatchDto>[]>("/admin/parents/import"),
    apiGet<Serialized<IdNameDto>[]>("/students"),
  ]);

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="admin" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex items-center justify-between">
          <PageHeader title={<>Parent onboarding</>} subtitle={<>Onboard guardians one at a time or in bulk and link them to their children. Every request — one
              parent or a whole file — is reviewed row by row by a principal or school admin other than the person who
              sent it, and only then are accounts created and sign-in details issued (to the approver).</>} />
          <div className="flex shrink-0 flex-col items-end gap-1 text-sm">
            <Link href="/admin/parents/directory" className="font-medium text-primary hover:underline">
              Parents &amp; children →
            </Link>
            <Link href="/admin" className="text-muted-foreground hover:underline">← Admin</Link>
          </div>
        </div>
        {(batches === null || students === null) && (
          <Alert variant="destructive">
            <AlertTitle>Some data could not be loaded</AlertTitle>
            <AlertDescription>
              {batches === null && "Batches already waiting for a second administrator are not listed. "}
              {students === null && "The pupil list is unavailable, so linking a guardian to a child will not work here yet."}
            </AlertDescription>
          </Alert>
        )}
        <ParentOnboard
          batches={batches ?? []}
          students={students ?? []}
          currentUserId={user.id}
          canStage={canStage}
          canApprove={canApprove}
        />
      </div>
    </AppShell>
  );
}
