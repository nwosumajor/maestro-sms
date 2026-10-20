"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { readApiError } from "@/lib/api-error";

/** Open a reconciliation case for a card payment the provider has not settled
 *  (stage 7d) — once; a second press opens the same case. */
export function OpenUnsettledCaseButton({ paymentId }: { paymentId: string }) {
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const open = async () => {
    setBusy(true);
    setError(null);
    const res = await fetch("/api/sms/fees/reconciliation/cases", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paymentId }),
    });
    setBusy(false);
    if (!res.ok) return setError(await readApiError(res));
    const c = (await res.json()) as { id: string };
    router.push(`/fees/reconciliation/cases/${c.id}`);
  };
  return (
    <span className="inline-flex flex-col items-end gap-1">
      <Button size="sm" variant="outline" onClick={open} disabled={busy}>
        {busy ? "Opening…" : "Open a case"}
      </Button>
      {error && <span className="text-xs text-destructive">{error}</span>}
    </span>
  );
}
