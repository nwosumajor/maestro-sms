"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { readApiError } from "@/lib/api-error";
import { sendWithStepUp } from "@/lib/stepup";

/** The cause is fixed (a subaccount re-mapped, a mis-filed charge explained):
 *  release the hold, and the next pull tries the settlement again. The note is
 *  audited — what was done, not just that something was. */
export function ResolveHoldForm({ holdId }: { holdId: string }) {
  const router = useRouter();
  const [note, setNote] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  return (
    <form
      className="flex flex-wrap items-end gap-2"
      onSubmit={async (e) => {
        e.preventDefault();
        if (note.trim().length < 3) return setError("Say what was fixed.");
        setBusy(true);
        setError(null);
        // Re-authenticated: releasing a hold lets its charges into a school's books.
        const res = await sendWithStepUp("POST", `operator/settlement-holds/${holdId}/resolve`, { note: note.trim() });
        setBusy(false);
        if (!res.ok) return setError(await readApiError(res));
        router.refresh();
      }}
    >
      <Input aria-label="What was fixed" className="h-9 w-72" value={note} onChange={(e) => setNote(e.target.value)} placeholder="What was fixed" maxLength={500} />
      <Button size="sm" variant="outline" type="submit" disabled={busy}>
        {busy ? "Releasing…" : "Fixed — try again next pull"}
      </Button>
      {error && <span className="text-sm text-destructive">{error}</span>}
    </form>
  );
}
