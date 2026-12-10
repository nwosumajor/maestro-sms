"use client";

import * as React from "react";
import { toMajor, toMinor } from "@sms/types";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { money } from "@/lib/format";
import { readApiError } from "@/lib/api-error";
import { duplicateReferenceRefusal } from "@/lib/duplicate-reference";

import { NumberInput } from "@/components/ui/number-input";
const METHODS = ["CASH", "BANK_TRANSFER", "CARD", "MOBILE_MONEY", "OTHER"] as const;

export function RecordPaymentForm({
  invoiceId,
  balanceMinor,
  currency,
}: {
  invoiceId: string;
  balanceMinor: number;
  currency: string;
}) {
  // MONEY RECEIVED ONLY. A refund is not recorded against an invoice any more:
  // it is asked for on the PAYMENT it returns (stage 7a — the payment page's
  // Refunds card), held while it waits, and decided by a second person.
  const router = useRouter();
  // toMajor/toMinor ask the CURRENCY how many minor units it has. Dividing and
  // multiplying by 100 is not a display rounding here — this field WRITES money.
  // In a zero-decimal currency (the CFA franc and ten others in the catalogue)
  // it prefilled a hundredth of the balance and then multiplied whatever the
  // bursar typed by 100 on the way back in.
  const [amountMajor, setAmountMajor] = React.useState(String(toMajor(balanceMinor, currency)));
  const [method, setMethod] = React.useState<(typeof METHODS)[number]>("CASH");
  // The bank transfer / teller-slip reference. It was never sent from this form,
  // so a payment recorded here could not be matched to a statement line — and
  // the duplicate check (stage 6c) had nothing to check.
  const [reference, setReference] = React.useState("");
  const [duplicate, setDuplicate] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [info, setInfo] = React.useState<string | null>(null);

  const submit = async (e: React.FormEvent | null, confirmDuplicateReference = false) => {
    e?.preventDefault();
    const amountMinor = toMinor(parseFloat(amountMajor), currency);
    if (!Number.isFinite(amountMinor) || amountMinor <= 0) {
      setError("Enter a valid amount.");
      return;
    }
    setBusy(true);
    setError(null);
    setInfo(null);
    setDuplicate(null);
    const res = await fetch(`/api/sms/invoices/${invoiceId}/payments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amountMinor, method, reference: reference.trim() || null, confirmDuplicateReference }),
    });
    setBusy(false);
    const dup = await duplicateReferenceRefusal(res);
    if (dup) return setDuplicate(dup);
    if (!res.ok) {
      // THE SERVER'S REASON, not a guess about it.
      //
      // Every 400 was replaced with "Amount exceeds the allowed limit", which
      // collapsed refusals that mean entirely different things and are fixed in
      // entirely different ways — and two of them are not about the amount at
      // all, so the sentence was simply false. Measured against the live API:
      //   "Invoice is cancelled"                    -> "Amount exceeds the allowed limit."
      //   "Invoice is already paid"                 -> "Amount exceeds the allowed limit."
      //   "Issue the invoice before recording payment"
      //   "Refund exceeds the amount paid 5000000"
      //   "Payment exceeds the outstanding balance 0. 10000000 is already
      //    awaiting approval on this invoice."
      // The last one exists precisely to tell a bursar WHY they are blocked;
      // this line threw it away. `readApiError` already reads the server's
      // message and falls back to a status interpretation when there is none.
      setError(await readApiError(res));
      return;
    }
    const pay = (await res.json()) as { status?: string };
    if (pay.status === "PENDING_APPROVAL") setInfo("Submitted for a second approver (maker-checker).");
    setReference("");
    router.refresh();
  };

  return (
    <form onSubmit={(e) => submit(e)} className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
      <div className="space-y-1.5">
        <Label htmlFor="amount">Amount ({currency})</Label>
        <NumberInput decimals={2}
          id="amount"
          value={amountMajor}
          onChange={(e) => setAmountMajor(e.target.value)}
          className="w-40"
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="method">Method</Label>
        <select
          id="method"
          value={method}
          onChange={(e) => setMethod(e.target.value as (typeof METHODS)[number])}
          className="h-9 rounded-md border border-input bg-background px-3 text-sm"
        >
          {METHODS.map((m) => (
            <option key={m} value={m}>
              {m.replace("_", " ")}
            </option>
          ))}
        </select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="reference">Reference (optional)</Label>
        <Input
          id="reference"
          value={reference}
          onChange={(e) => setReference(e.target.value)}
          placeholder="Transfer or slip no."
          maxLength={128}
          className="w-44"
        />
      </div>
      <Button type="submit" disabled={busy}>
        {busy ? "Recording…" : `Record ${money(toMinor(parseFloat(amountMajor || "0"), currency), currency)}`}
      </Button>
      {duplicate && (
        <div className="w-full space-y-2 rounded-md border border-amber-500/50 bg-amber-500/5 p-3 text-sm">
          <p>{duplicate}</p>
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => submit(null, true)}>
            It is a different payment — record it
          </Button>
        </div>
      )}
      {error && <p className="text-sm text-destructive sm:ml-3">{error}</p>}
      {info && <p className="text-sm text-muted-foreground sm:ml-3">{info}</p>}
    </form>
  );
}
