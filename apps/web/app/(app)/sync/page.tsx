import { auth } from "@/lib/auth";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { SyncList } from "@/components/offline/SyncList";

export const dynamic = "force-dynamic";

/**
 * What this device is holding to send — reached from the header's offline pill.
 * Inside AppShell like every page: SyncList reads the OfflineProvider that the
 * shell mounts, and without it the page sat on "Reading this device…" for ever.
 */
export default async function SyncPage() {
  const session = await auth();
  const user = session!.user;
  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} permissions={user.permissions}>
      <div className="mx-auto max-w-3xl space-y-4">
        <PageHeader
          title="Offline work on this device"
          subtitle="Registers, scans, clock-ins, marks and registrations recorded without a connection, and what happened when they were sent."
        />
        <SyncList />
      </div>
    </AppShell>
  );
}
