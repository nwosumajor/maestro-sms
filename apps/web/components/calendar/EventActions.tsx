"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { readApiError } from "@/lib/api-error";
import { EventForm, type EditableEvent } from "./EventForm";

/**
 * Edit and Delete for ONE event, shown only where the server said this reader
 * may change it (`canEdit`: its creator, or the school's leadership).
 *
 * Delete asks twice IN THE PAGE rather than through a browser `confirm()`: a
 * native dialog blocks the tab and cannot say what is about to go.
 */
export function EventActions({ event }: { event: EditableEvent }) {
  const router = useRouter();
  const [mode, setMode] = React.useState<"idle" | "edit" | "confirm">("idle");
  const [busy, setBusy] = React.useState(false);
  const [err, setErr] = React.useState<string | null>(null);
  const repeats = !!event.recurrence && event.recurrence !== "NONE";

  const remove = async () => {
    setBusy(true);
    setErr(null);
    const res = await fetch(`/api/sms/events/${event.id}`, { method: "DELETE" });
    setBusy(false);
    if (res.ok) {
      setMode("idle");
      router.refresh();
    } else setErr(await readApiError(res));
  };

  if (mode === "edit") {
    return (
      <div className="basis-full rounded-md border border-border p-3">
        <EventForm editing={event} onDone={() => setMode("idle")} />
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      {mode === "confirm" ? (
        <>
          <span className="text-sm">
            Delete “{event.title}”{repeats ? " and every time it repeats" : ""}?
          </span>
          <Button size="sm" variant="destructive" onClick={remove} disabled={busy}>Delete</Button>
          <Button size="sm" variant="ghost" onClick={() => setMode("idle")} disabled={busy}>Keep it</Button>
        </>
      ) : (
        <>
          <Button size="sm" variant="outline" onClick={() => setMode("edit")}>Edit</Button>
          <Button size="sm" variant="ghost" onClick={() => setMode("confirm")}>Delete</Button>
        </>
      )}
      {err && <p className="w-full text-sm text-destructive">{err}</p>}
    </div>
  );
}
