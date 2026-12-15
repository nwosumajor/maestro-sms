import { hasPermission } from "@/lib/permissions";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { AppShell } from "@/components/shell/AppShell";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { NotificationInbox, type InboxData } from "@/components/notifications/NotificationInbox";
import { SendAnnouncement } from "@/components/notifications/SendAnnouncement";
import { DeliveryProblems } from "@/components/notifications/DeliveryProblems";
import { PageHeader } from "@/components/shell/PageHeader";

export const dynamic = "force-dynamic";

export default async function NotificationsPage() {
  const session = await auth();
  const user = session!.user;
  if (!hasPermission(user.permissions, "notification.read")) redirect("/dashboard");
  const canSend = hasPermission(user.permissions, "notification.send");
  const [data, users] = await Promise.all([
    apiGet<InboxData>("/notifications"),
    hasPermission(user.permissions, "directory.people.read") ? apiGet<{ id: string; name: string; roles: string[] }[]>("/directory/people") : Promise.resolve(null),
  ]);

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="notifications" permissions={user.permissions}>
      <div className="space-y-6">
        <PageHeader title={<>Notifications</>} subtitle={<>Your inbox. Attendance alerts, invoices, receipts, and announcements
            arrive here; external email delivery happens asynchronously.</>} />
        {data === null ? (
          <Alert variant="info">
            <AlertTitle>No access</AlertTitle>
            <AlertDescription>Your session expired — sign in again.</AlertDescription>
          </Alert>
        ) : (
          <>
            {/* Staff only, and silent unless something actually failed. */}
            {canSend && <DeliveryProblems canFixEmails={hasPermission(user.permissions, "rbac.manage")} />}
            {canSend && users && <SendAnnouncement users={users} />}
            <NotificationInbox initial={data} />
          </>
        )}
      </div>
    </AppShell>
  );
}
