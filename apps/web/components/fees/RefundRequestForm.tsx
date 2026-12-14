"use client";

import { useChoice } from "@/lib/use-choice";
import * as React from "react";
import { useRouter } from "next/navigation";
import { toMinor } from "@sms/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useFormat } from "@/components/shell/RegionProvider";
import { readApiError } from "@/lib/api-error";

import { NumberInput } from "@/components/ui/number-input";
type Part = { invoiceId: string; invoiceReference: string; refundableMinor: number; reason: string };

/**
 * Ask to give some of a payment back (stage 7a). Nothing moves on asking: the
 * amount is HELD against the payment, a fee approver other than the asker
 * decides it under Approvals, and the money is recorded when it is sent. The
 * form carries one idempotency key for its life, so a double-click — or a
 * retry after a dropped connection — is one request, not two.
 */
export function RefundRequestForm({ paymentId, currency, parts, cardPossible }: { paymentId: string; currency: string; parts: Part[]; cardPossible: boolean }) {
  const router = useRouter();
  const { money } = useFormat();
  const open = parts.filter((p) => p.refundableMinor > 0);
  const [invoiceId, setInvoiceId] = useChoice(open.map((o) => o.invoiceId));
  const [amount, setAmount] = React.useState("");
  const [reason, setReason] = React.useState("");
  const [destinationType, setDestinationType] = React.useState<"MANUAL" | "ORIGINAL_METHOD">(cardPossible ? "ORIGINAL_METHOD" : "MANUAL");
  const [destination, setDestination] = React.useState("");
  const [key, setKey] = React.useState(() => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`));
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [done, setDone] = React.useState<string | null>(null);

  if (open.length === 0) return <p className="text-sm text-muted-foreground">Nothing of this payment can be refunded now.</p>;
  const part = open.find((p) => p.invoiceId === invoiceId) ?? open[0];
  const amountMinor = toMinor(parseFloat(amount || "0"), currency);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setDone(null);
    if (!Number.isFinite(amountMinor) || amountMinor <= 0) return setError("Enter an amount above zero.");
    if (amountMinor > part.refundableMinor) return setError(`At most ${money(part.refundableMinor, currency)} can be refunded off ${part.invoiceReference} — ${part.reason}.`);
    if (reason.trim().length < 3) return setError("Say why the money is being returned.");
    setBusy(true);
    const res = await fetch(`/api/sms/payments/${paymentId}/refunds`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        invoiceId: part.invoiceId,
        amountMinor,
        reason: reason.trim(),
        destinationType,
        destination: destinationType === "MANUAL" ? destination.trim() || undefined : undefined,
        idempotencyKey: key,
      }),
    });
    setBusy(false);
    if (!res.ok) return setError(await readApiError(res));
    const out = (await res.json()) as { number: string };
    setDone(`${out.number} is waiting for a fee approver (under Approvals).`);
    setAmount("");
    setReason("");
    setDestination("");
    // A NEW request from here on: the key belongs to the one just made.
    setKey(typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
    router.refresh();
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      {open.length > 1 && (
        <div className="space-y-1.5">
          <Label htmlFor="rf-invoice">Comes off</Label>
          <select id="rf-invoice" value={invoiceId} onChange={(e) => setInvoiceId(e.target.value)} className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm">
            {open.map((p) => (
              <option key={p.invoiceId} value={p.invoiceId}>
                {p.invoiceReference} — up to {money(p.refundableMinor, currency)}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="space-y-1.5">
        <Label htmlFor="rf-amount">Amount ({currency})</Label>
        <NumberInput decimals={2} id="rf-amount" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" />
        <p className="text-xs text-muted-foreground">
          Up to {money(part.refundableMinor, currency)} off {part.invoiceReference} — {part.reason}.
        </p>
      </div>
      <fieldset className="space-y-1.5">
        <legend className="text-sm font-medium">How it goes back</legend>
        {cardPossible && (
          <label className="flex items-start gap-2 text-sm">
            <input type="radio" name="rf-dest" className="mt-1" checked={destinationType === "ORIGINAL_METHOD"} onChange={() => setDestinationType("ORIGINAL_METHOD")} />
            <span>To the card that paid, through the card provider</span>
          </label>
        )}
        <label className="flex items-start gap-2 text-sm">
          <input type="radio" name="rf-dest" className="mt-1" checked={destinationType === "MANUAL"} onChange={() => setDestinationType("MANUAL")} />
          <span>
            Paid out by the school (transfer, cash)
            <span className="block text-xs text-muted-foreground">Recorded when it is paid, with the reference that proves it.</span>
          </span>
        </label>
        {destinationType === "MANUAL" && (
          <Input aria-label="Where the money goes" value={destination} onChange={(e) => setDestination(e.target.value)} placeholder="e.g. transfer to the account ending 1234" maxLength={200} />
        )}
      </fieldset>
      <div className="space-y-1.5">
        <Label htmlFor="rf-reason">Why</Label>
        <Input id="rf-reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. withdrew before term began" maxLength={500} />
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
      {done && <p className="text-sm text-emerald-700 dark:text-emerald-400">{done}</p>}
      <Button type="submit" variant="outline" disabled={busy}>
        {busy ? "Sending…" : `Ask to refund ${money(Number.isFinite(amountMinor) ? amountMinor : 0, currency)}`}
      </Button>
    </form>
  );
}
