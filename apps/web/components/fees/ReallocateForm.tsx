"use client";

import { useChoice } from "@/lib/use-choice";
import * as React from "react";
import { useRouter } from "next/navigation";
import { toMajor, toMinor } from "@sms/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { readApiError } from "@/lib/api-error";
import { useFormat } from "@/components/shell/RegionProvider";

import { NumberInput } from "@/components/ui/number-input";
type Option = { invoiceId: string; reference: string; amountMinor: number };

/**
 * Ask for part of a payment to be moved from one of the pupil's invoices to
 * another (stage 5b). Nothing moves on asking: a fee approver other than the
 * asker decides under Approvals, and everything is checked again then. The
 * amount is capped in the form by what is on the source and what the target
 * still owes — the same limits the server enforces, so a refusal is rare and
 * says which one.
 */
export function ReallocateForm({ paymentId, currency, sources, targets }: { paymentId: string; currency: string; sources: Option[]; targets: Option[] }) {
  const router = useRouter();
  const { money } = useFormat();
  const [from, setFrom] = useChoice(sources.map((s) => s.invoiceId));
  const toOptions = targets.filter((t) => t.invoiceId !== from && t.amountMinor > 0);
  const [to, setTo] = useChoice(toOptions.map((t) => t.invoiceId));
  const [amount, setAmount] = React.useState("");
  const [reason, setReason] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [info, setInfo] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!toOptions.some((t) => t.invoiceId === to)) setTo(toOptions[0]?.invoiceId ?? "");
  }, [from]); // eslint-disable-line react-hooks/exhaustive-deps

  const src = sources.find((s) => s.invoiceId === from);
  const dst = targets.find((t) => t.invoiceId === to);
  const max = Math.min(src?.amountMinor ?? 0, dst?.amountMinor ?? 0);
  const amountMinor = toMinor(parseFloat(amount || "0"), currency);

  if (sources.length === 0) return <p className="text-sm text-muted-foreground">None of this payment is applied to an invoice right now.</p>;
  if (toOptions.length === 0) {
    return <p className="text-sm text-muted-foreground">This pupil has no other open invoice in {currency} for the money to go to.</p>;
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfo(null);
    if (!Number.isFinite(amountMinor) || amountMinor <= 0) return setError("Enter an amount above zero.");
    if (amountMinor > max) return setError(`At most ${money(max, currency)} can move between these two invoices.`);
    setBusy(true);
    const res = await fetch(`/api/sms/payments/${paymentId}/reallocate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fromInvoiceId: from, toInvoiceId: to, amountMinor, reason }),
    });
    setBusy(false);
    if (!res.ok) return setError(await readApiError(res));
    setInfo("Sent for approval. Nothing moves until a fee approver approves it under Approvals.");
    setAmount("");
    setReason("");
    router.refresh();
  };

  return (
    <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2 [&>*]:min-w-0">
      <div className="space-y-1.5">
        <Label htmlFor="re-from">From</Label>
        <select id="re-from" value={from} onChange={(e) => setFrom(e.target.value)} className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm">
          {sources.map((s) => (
            <option key={s.invoiceId} value={s.invoiceId}>
              {s.reference} — up to {money(s.amountMinor, currency)} can move
            </option>
          ))}
        </select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="re-to">To</Label>
        <select id="re-to" value={to} onChange={(e) => setTo(e.target.value)} className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm">
          {toOptions.map((t) => (
            <option key={t.invoiceId} value={t.invoiceId}>
              {t.reference} — still owes {money(t.amountMinor, currency)}
            </option>
          ))}
        </select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="re-amount">Amount ({currency})</Label>
        <div className="flex flex-wrap gap-2">
          <NumberInput decimals={2} id="re-amount" value={amount} onChange={(e) => setAmount(e.target.value)} className="w-40" />
          <Button type="button" variant="ghost" size="sm" onClick={() => setAmount(String(toMajor(max, currency)))}>
            Most possible ({money(max, currency)})
          </Button>
        </div>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="re-reason">Why</Label>
        <Input id="re-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder="e.g. keyed against the wrong term" />
      </div>
      <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
        <Button type="submit" disabled={busy || reason.trim().length < 3}>
          {busy ? "Sending…" : `Ask to move ${money(Number.isFinite(amountMinor) ? amountMinor : 0, currency)}`}
        </Button>
        {error && <p className="text-sm text-destructive">{error}</p>}
        {info && <p className="text-sm text-muted-foreground">{info}</p>}
      </div>
    </form>
  );
}
