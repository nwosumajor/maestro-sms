"use client";

import { postWithStepUp } from "@/lib/stepup";
import * as React from "react";
import { useRouter } from "next/navigation";
import { REFUND_PAYOUT_METHODS } from "@sms/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { readApiError } from "@/lib/api-error";

/**
 * What the finance office can do with one refund, by where it stands (stage 7a).
 *
 *   approved / failed, paid by the school  -> record the payout (how, and the
 *                                             reference that proves it)
 *   approved / failed, back to the card    -> send it to the card provider
 *   processing (card)                      -> ask the provider what happened —
 *                                             never pay it by hand meanwhile
 *   approved / failed                      -> cancel (releases what it held)
 *
 * A request still awaiting a decision has no action here: the fee approver
 * decides it under Approvals.
 */
export function RefundActions({
  refund,
  canProcess,
  canCancel,
}: {
  refund: { id: string; number: string; status: string; destinationType: string };
  canProcess: boolean;
  canCancel: boolean;
}) {
  const router = useRouter();
  const [mode, setMode] = React.useState<"none" | "payout" | "cancel">("none");
  const [method, setMethod] = React.useState<string>("BANK_TRANSFER");
  const [reference, setReference] = React.useState("");
  const [reason, setReason] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const open = refund.status === "APPROVED" || refund.status === "FAILED";
  const card = refund.destinationType === "ORIGINAL_METHOD";

  const post = async (path: string, body?: unknown) => {
    setError(null);
    setBusy(true);
    // Paying out and sending move money, so the API asks for a fresh
    // re-authentication on those two; cancel and check do not.
    const res =
      path === "payout" || path === "send"
        ? await postWithStepUp(`fees/refunds/${refund.id}/${path}`, body ?? {})
        : await fetch(`/api/sms/fees/refunds/${refund.id}/${path}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body ?? {}),
          });
    setBusy(false);
    if (!res.ok) return setError(await readApiError(res));
    setMode("none");
    router.refresh();
  };

  if (refund.status === "REQUESTED") return <span className="text-xs text-muted-foreground">Awaiting a fee approver</span>;
  if (!open && !(card && refund.status === "PROCESSING")) return null;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        {canProcess && open && !card && mode !== "payout" && (
          <Button size="sm" variant="outline" onClick={() => setMode("payout")} disabled={busy}>
            Record payout
          </Button>
        )}
        {canProcess && open && card && (
          <Button size="sm" variant="outline" onClick={() => post("send")} disabled={busy}>
            {busy ? "Sending…" : refund.status === "FAILED" ? "Send to card again" : "Send to card"}
          </Button>
        )}
        {canProcess && card && refund.status === "PROCESSING" && (
          <Button size="sm" variant="outline" onClick={() => post("check")} disabled={busy}>
            {busy ? "Asking…" : "Check with the provider"}
          </Button>
        )}
        {canCancel && open && mode !== "cancel" && (
          <Button size="sm" variant="ghost" onClick={() => setMode("cancel")} disabled={busy}>
            Cancel
          </Button>
        )}
      </div>
      {card && refund.status === "PROCESSING" && (
        <p className="text-xs text-muted-foreground">With the card provider. Do not pay this by hand — it may still arrive on the card.</p>
      )}
      {mode === "payout" && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (reference.trim().length < 2) return setError("Record the transfer or voucher reference that proves the money went.");
            void post("payout", { method, reference: reference.trim() });
          }}
        >
          <select
            aria-label={`How ${refund.number} was paid out`}
            value={method}
            onChange={(e) => setMethod(e.target.value)}
            className="h-9 rounded-md border border-input bg-background px-2 text-sm"
          >
            {REFUND_PAYOUT_METHODS.map((m) => (
              <option key={m} value={m}>
                {m.toLowerCase().replace(/_/g, " ")}
              </option>
            ))}
          </select>
          <Input
            aria-label={`Payout reference for ${refund.number}`}
            className="h-9 w-48"
            value={reference}
            onChange={(e) => setReference(e.target.value)}
            placeholder="Transfer / voucher ref"
            maxLength={120}
          />
          <Button size="sm" type="submit" disabled={busy}>
            {busy ? "Recording…" : "It has been paid"}
          </Button>
          <Button size="sm" type="button" variant="ghost" onClick={() => setMode("none")}>
            Back
          </Button>
        </form>
      )}
      {mode === "cancel" && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (reason.trim().length < 3) return setError("Say why the refund is being cancelled.");
            void post("cancel", { reason: reason.trim() });
          }}
        >
          <Input aria-label={`Why ${refund.number} is cancelled`} className="h-9 w-64" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why it is cancelled" maxLength={500} />
          <Button size="sm" type="submit" variant="outline" disabled={busy}>
            {busy ? "Cancelling…" : "Cancel the refund"}
          </Button>
          <Button size="sm" type="button" variant="ghost" onClick={() => setMode("none")}>
            Back
          </Button>
        </form>
      )}
      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>
  );
}
