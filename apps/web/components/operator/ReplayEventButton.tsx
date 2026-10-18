"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { readApiError } from "@/lib/api-error";
import { sendWithStepUp } from "@/lib/stepup";

/** Replay one FAILED (or stuck) webhook delivery, then redraw the inbox. */
export function ReplayEventButton({ id }: { id: string }) {
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<string | null>(null);
  return (
    <span className="inline-flex flex-col items-end gap-1">
      <Button
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setMsg(null);
          // Asks for the password when the API requires it (a replay can post a payment).
          const res = await sendWithStepUp("POST", `operator/gateway-events/${id}/replay`);
          setBusy(false);
          if (!res.ok) return setMsg(await readApiError(res));
          router.refresh();
        }}
      >
        {busy ? "Replaying…" : "Replay"}
      </Button>
      {msg && <span className="max-w-[16rem] text-xs text-destructive">{msg}</span>}
    </span>
  );
}
