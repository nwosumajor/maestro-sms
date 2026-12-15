import { SyncList } from "@/components/offline/SyncList";

export const dynamic = "force-dynamic";

/** What this device is holding to send — reached from the header's offline pill. */
export default function SyncPage() {
  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <div>
        <h1 className="text-xl font-semibold">Offline work on this device</h1>
        <p className="text-sm text-muted-foreground">
          Registers, gate scans and clock-ins recorded without a connection, and what happened when they were sent.
        </p>
      </div>
      <SyncList />
    </div>
  );
}
