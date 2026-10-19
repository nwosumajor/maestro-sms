"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { readApiError } from "@/lib/api-error";

/**
 * Ask for a receipt to be voided (stage 6b). Nothing changes on asking: a fee
 * approver other than the asker decides under Approvals, and the receipt is
 * checked again then. With a replacement (the default), the payment gets a new
 * receipt with a new number and code; without one, it is left with none — for
 * a receipt that should no longer stand at all. The payment itself is never
 * changed by either.
 */
export function ReceiptVoidForm({ receiptId, number }: { receiptId: string; number: string }) {
  const router = useRouter();
  const [reason, setReason] = React.useState("");
  const [reissue, setReissue] = React.useState(true);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (reason.trim().length < 3) return setError("Say why the receipt is being voided.");
    setBusy(true);
    const res = await fetch(`/api/sms/receipts/${receiptId}/void`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: reason.trim(), reissue }),
    });
    setBusy(false);
    if (!res.ok) return setError(await readApiError(res));
    setReason("");
    router.refresh();
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      <div className="space-y-1.5">
        <Label htmlFor="rv-reason">Why is {number} being voided?</Label>
        <Input id="rv-reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. the printed copy was lost" maxLength={500} />
      </div>
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-1" checked={reissue} onChange={(e) => setReissue(e.target.checked)} />
        <span>
          Issue a replacement with a new number and code.
          <span className="block text-xs text-muted-foreground">
            Untick only if this payment should have no receipt at all — for example, the money was handed back.
          </span>
        </span>
      </label>
      {error && <p className="text-sm text-destructive">{error}</p>}
      <Button type="submit" variant="outline" disabled={busy}>
        {busy ? "Sending…" : "Ask for approval"}
      </Button>
    </form>
  );
}
