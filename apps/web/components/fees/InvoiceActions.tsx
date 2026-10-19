"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import type { CancelInvoiceResultDto } from "@sms/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { readApiError } from "@/lib/api-error";
import { readJson } from "@/lib/read-json";
import { useFormat } from "@/components/shell/RegionProvider";

/**
 * Issue / cancel an invoice.
 *
 * CANCEL ASKS WHY, and says what will happen to the money (finding F-1, stage
 * 5b): an invoice holding nothing is cancelled at once; one holding money is
 * cancelled INTO THE PUPIL'S CREDIT, which a different fee approver must
 * approve — so the form says so before it is pressed, and says "sent for
 * approval" after, rather than reading like a cancel that did nothing. A
 * payment still awaiting approval blocks it: what the bill holds must be
 * settled first. Every failure shows the SERVER's reason.
 */
export function InvoiceActions({
  invoiceId,
  status,
  currency,
  amountPaidMinor,
  pendingApprovalMinor,
  pendingCancellation,
}: {
  invoiceId: string;
  status: string;
  currency: string;
  amountPaidMinor: number;
  pendingApprovalMinor: number;
  /** A cancellation into credit already awaiting a fee approver. */
  pendingCancellation: { amountMinor: number; requestedByName: string | null } | null;
}) {
  const router = useRouter();
  const { money } = useFormat();
  const [busy, setBusy] = React.useState(false);
  const [cancelling, setCancelling] = React.useState(false);
  const [reason, setReason] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [info, setInfo] = React.useState<string | null>(null);

  const waiting = pendingApprovalMinor !== 0;
  const holdsMoney = amountPaidMinor > 0;
  const cancellable = status !== "CANCELLED" && !pendingCancellation && (status !== "PAID" || holdsMoney);

  const post = async (action: "issue" | "cancel", body?: unknown) => {
    setBusy(true);
    setError(null);
    setInfo(null);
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
    if (action === "cancel") {
      const out = await readJson<CancelInvoiceResultDto>(res);
      if (out && "pendingApproval" in out) {
        setInfo(`Sent for approval. Nothing changes until a fee approver approves it; then ${money(out.creditMinor, currency)} moves into the pupil's credit.`);
      }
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
            disabled={busy || waiting}
            title={waiting ? "A payment on this invoice is waiting for approval — decide it first" : undefined}
            onClick={() => setCancelling(true)}
          >
            {holdsMoney ? "Cancel into credit…" : "Cancel"}
          </Button>
        )}
      </div>
      {pendingCancellation && (
        <p className="max-w-xs text-right text-xs text-amber-600 dark:text-amber-400">
          Cancellation into credit awaiting a fee approver
          {pendingCancellation.requestedByName ? ` (asked by ${pendingCancellation.requestedByName})` : ""} —{" "}
          {money(pendingCancellation.amountMinor, currency)} would move to the pupil&apos;s credit. Decide it under Approvals.
        </p>
      )}
      {cancellable && waiting && (
        <p className="max-w-xs text-right text-xs text-muted-foreground">
          A payment is waiting for approval. Approve or reject it before cancelling.
        </p>
      )}
      {cancelling && (
        <form
          className="flex w-full max-w-sm flex-col items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void post("cancel", { reason });
          }}
        >
          {holdsMoney && (
            <p className="text-right text-xs text-muted-foreground">
              {money(amountPaidMinor, currency)} has been paid on this invoice. Cancelling moves it into the pupil&apos;s credit,
              where it can go on another bill or be refunded. A fee approver other than you must approve it first.
            </p>
          )}
          <div className="flex w-full flex-wrap items-center justify-end gap-2">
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
              {busy ? "Sending…" : holdsMoney ? "Ask to cancel into credit" : "Cancel invoice"}
            </Button>
            <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={() => { setCancelling(false); setError(null); }}>
              Keep it
            </Button>
          </div>
        </form>
      )}
      {info && <p className="max-w-sm text-right text-xs text-muted-foreground">{info}</p>}
      {error && <p className="max-w-sm text-right text-xs text-destructive">{error}</p>}
    </div>
  );
}
