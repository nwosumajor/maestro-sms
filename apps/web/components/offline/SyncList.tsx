"use client";

// Everything this device is holding for the signed-in person: waiting to send,
// or refused by the server and waiting for them to read. Nothing a person did
// offline disappears without passing through here or succeeding.
import * as React from "react";
import { Button } from "@/components/ui/button";
import { useFormat } from "@/components/shell/RegionProvider";
import { dismiss, listOutbox, onOutboxChange, retry } from "@/lib/offline/outbox";
import type { OutboxItem } from "@/lib/offline/store";
import { useOffline } from "./OfflineProvider";

export function SyncList() {
  const o = useOffline();
  const { dateTime } = useFormat();
  const [items, setItems] = React.useState<OutboxItem[] | null>(null);
  const [busy, setBusy] = React.useState(false);

  const load = React.useCallback(async () => {
    try {
      setItems(await listOutbox());
    } catch {
      setItems([]);
    }
  }, []);
  React.useEffect(() => {
    void load();
    return onOutboxChange(() => void load());
  }, [load]);

  if (!o || items === null) return <p className="text-sm text-muted-foreground">Reading this device…</p>;
  const mine = items.filter((i) => i.userId === o.userId);
  const waiting = mine.filter((i) => i.state === "WAITING");
  const attention = mine.filter((i) => i.state === "ATTENTION");
  const others = items.length - mine.length;

  return (
    <div className="space-y-6">
      <p className="text-sm text-muted-foreground">
        {!o.online
          ? "No connection — anything you record is kept on this device and sent when the connection returns."
          : waiting.some((i) => i.attempts > 0)
            ? // The browser's "online" flag stays true on a Wi-Fi router whose
              // internet is down — so say what the last TRY found, not what it claims.
              "This device has a network, but the school's system could not be reached on the last try — it keeps trying."
            : "Connected."}{" "}
        Each item is sent once, however many times the device has to try.
      </p>

      <section className="space-y-2">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-base font-semibold">Waiting to sync ({waiting.length})</h2>
          {waiting.length > 0 && (
            <Button
              size="sm"
              disabled={busy || !o.online}
              onClick={async () => {
                setBusy(true);
                await o.sendNow();
                setBusy(false);
              }}
            >
              {busy ? "Sending…" : "Send now"}
            </Button>
          )}
        </div>
        {waiting.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing waiting — everything you recorded has reached the school.</p>
        ) : (
          <ul className="divide-y divide-border rounded-lg border border-border">
            {waiting.map((i) => (
              <li key={i.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                <span>
                  {i.label}
                  <span className="block text-xs text-muted-foreground">
                    Recorded {dateTime(new Date(i.occurredAt).toISOString())}
                    {i.attempts > 0 && i.error ? ` · last try: ${i.error}` : ""}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {attention.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-base font-semibold text-destructive">Needs your attention ({attention.length})</h2>
          <p className="text-sm text-muted-foreground">
            The school&rsquo;s system refused these. They have NOT been recorded. Read the reason, put it right (or ask the office),
            then send it again or dismiss it.
          </p>
          <ul className="divide-y divide-border rounded-lg border border-destructive/40">
            {attention.map((i) => (
              <li key={i.id} className="space-y-1 px-3 py-2 text-sm">
                <div className="font-medium">{i.label}</div>
                <div className="text-xs text-muted-foreground">Recorded {dateTime(new Date(i.occurredAt).toISOString())}</div>
                <div className="text-destructive">{i.error}</div>
                <div className="flex gap-2 pt-1">
                  <Button size="sm" variant="outline" onClick={() => void retry(i.id)}>
                    Send again
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void dismiss(i.id)}>
                    Dismiss
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {others > 0 && (
        <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          This device also holds {others} item{others === 1 ? "" : "s"} recorded by another account. They are sent only when that person
          signs in here again — never under your name.
        </p>
      )}
    </div>
  );
}
