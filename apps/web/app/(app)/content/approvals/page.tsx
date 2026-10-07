import type { LmsContentDto, Serialized } from "@sms/types";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { redirect } from "next/navigation";
import { hasPermission } from "@/lib/permissions";
import { AppShell } from "@/components/shell/AppShell";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { ApprovalQueue } from "@/components/lms/ApprovalQueue";
import { PageHeader } from "@/components/shell/PageHeader";
import { requireModule } from "@/lib/module-gate";
import { MODULES } from "@sms/types";

export const dynamic = "force-dynamic";

// The principal's LMS content approval queue (school-wide, PENDING_APPROVAL).
// Gated by lms.content.approve at the API; separation of duties is enforced by
// the workflow engine — the approver can never be the author.
export default async function ContentApprovalsPage() {
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.LMS);

  // Needs lms.content.approve. Ungated, this page loaded for every role and
  // asked anyway — 16 refusals in a single 18-role pass.
  if (!hasPermission(user.permissions, "lms.content.approve")) redirect("/dashboard");
  const pending = await apiGet<Serialized<LmsContentDto>[]>("/content/approvals/pending");

  return (
    <AppShell
      schoolName={user.schoolName}
      userName={user.name ?? "User"}
      active="classes"
      permissions={user.permissions}
    >
      <div className="space-y-6">
        <PageHeader title={<>Content approvals</>} subtitle={<>Learning content goes live after two approvals — the head
            teacher, then the principal. Once published, pupils who take the subject see it, and they and their
            guardians are told. You can also send an item back for revision or reject it.</>} />

        {pending === null ? (
          // The permission was checked above, so null here is a failed read,
          // not a refusal — saying "no access" would send the reader to an
          // administrator over a page that will load on refresh.
          <Alert variant="info">
            <AlertTitle>Could not load the queue</AlertTitle>
            <AlertDescription>The approval queue did not load. Refresh the page to try again.</AlertDescription>
          </Alert>
        ) : (
          <ApprovalQueue initial={pending} />
        )}
      </div>
    </AppShell>
  );
}
