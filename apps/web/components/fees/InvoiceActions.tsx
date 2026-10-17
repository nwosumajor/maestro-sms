"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { readApiError } from "@/lib/api-error";

/**
 * Issue / cancel an invoice.
 *
 * CANCEL ASKS WHY, and is not offered on a bill that holds money (finding F-1):
 * the API refuses it — a part-paid invoice used to be cancellable with its
 * money stranded on a cancelled bill — so the control says what to do instead
 * rather than failing on press. Every failure shows the SERVER's reason; this
 * component used to ignore a refusal entirely.
 */
export function InvoiceActions({
  invoiceId,
  status,
  amountPaidMinor,
  pendingApprovalMinor,
}: {
  invoiceId: string;
  status: string;
  amountPaidMinor: number;
  pendingApprovalMinor: number;
}) {
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);
  const [cancelling, setCancelling] = React.useState(false);
  const [reason, setReason] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);

  const holdsMoney = amountPaidMinor !== 0 || pendingApprovalMinor !== 0;
  const cancellable = status !== "PAID" && status !== "CANCELLED";

  const post = async (action: "issue" | "cancel", body?: unknown) => {
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/sms/invoices/${invoiceId}/${action}`, {
      method: "POST",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    setBusy(false);
    if (!res.ok) {
      setError(await readApiError(res));
      return;
    }
    setCancelling(false);
    setReason("");
    router.refresh();
  };

  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex gap-2">
        {status === "DRAFT" && (
          <Button size="sm" disabled={busy} onClick={() => post("issue")}>
            Issue invoice
          </Button>
        )}
        {cancellable && !cancelling && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || holdsMoney}
            title={holdsMoney ? "Money is recorded against this invoice — refund it first" : undefined}
            onClick={() => setCancelling(true)}
          >
            Cancel
          </Button>
        )}
      </div>
      {cancellable && holdsMoney && (
        <p className="max-w-xs text-right text-xs text-muted-foreground">
          {pendingApprovalMinor !== 0
            ? "A payment is waiting for approval. Approve or reject it before cancelling."
            : "Money has been paid against this invoice. Record a refund first; once nothing is paid it can be cancelled."}
        </p>
      )}
      {cancelling && (
        <form
          className="flex w-full max-w-sm flex-wrap items-center justify-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void post("cancel", { reason });
          }}
        >
          <Input
            aria-label="Why is this invoice being cancelled?"
            placeholder="Reason for cancelling (the family is told it is withdrawn)"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={500}
            className="h-8 min-w-0 flex-1"
            autoFocus
          />
          <Button size="sm" variant="destructive" type="submit" disabled={busy || reason.trim().length < 3}>
            {busy ? "Cancelling…" : "Cancel invoice"}
          </Button>
          <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={() => { setCancelling(false); setError(null); }}>
            Keep it
          </Button>
        </form>
      )}
      {error && <p className="max-w-sm text-right text-xs text-destructive">{error}</p>}
    </div>
  );
}
