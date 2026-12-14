"use client";

import { useChoice } from "@/lib/use-choice";
import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { RecordAcrossResultDto, Serialized, StudentOpenInvoicesDto } from "@sms/types";
import { planAllocation, toMinor } from "@sms/types";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { readApiError } from "@/lib/api-error";
import { duplicateReferenceRefusal } from "@/lib/duplicate-reference";
import { readJson } from "@/lib/read-json";
import { useFormat } from "@/components/shell/RegionProvider";

import { NumberInput } from "@/components/ui/number-input";
const METHODS = ["CASH", "BANK_TRANSFER", "CARD", "MOBILE_MONEY", "OTHER"] as const;

/**
 * The preview is `planAllocation` — the SAME function the server posts with —
 * run over the outstanding figures the server sent. So what the recorder sees
 * is what is written, unless a bill changes between opening the form and
 * pressing Record (the server re-plans under its locks and returns the split
 * it actually made, which is what the confirmation shows).
 */
export function RecordAcrossForm({ data }: { data: Serialized<StudentOpenInvoicesDto> }) {
  const router = useRouter();
  const { money, shortDate } = useFormat();
  const withBills = data.currencies.filter((c) => c.invoices.length > 0);
  const [currency, setCurrency] = useChoice(withBills.map((b) => b.currency));
  const [chosen, setChosen] = React.useState<string[]>([]);
  const [amount, setAmount] = React.useState("");
  const [method, setMethod] = React.useState<(typeof METHODS)[number]>("CASH");
  const [reference, setReference] = React.useState("");
  const [duplicate, setDuplicate] = React.useState<string | null>(null);
  const [excessToCredit, setExcessToCredit] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [done, setDone] = React.useState<RecordAcrossResultDto | null>(null);

  const group = data.currencies.find((c) => c.currency === currency);
  const invoices = group?.invoices ?? [];
  const amountMinor = currency ? toMinor(parseFloat(amount || "0"), currency) : 0;
  const plan = planAllocation(invoices, Number.isFinite(amountMinor) ? amountMinor : 0, chosen.length ? chosen : null);
  const planned = new Map(plan.lines.map((l) => [l.invoiceId, l.amountMinor]));
  const owed = (chosen.length ? invoices.filter((i) => chosen.includes(i.id)) : invoices).reduce((n, i) => n + i.outstandingMinor, 0);

  if (withBills.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        {data.studentName} has no open invoices — nothing is owed, so there is nothing for a payment to settle.
      </p>
    );
  }

  const toggle = (id: string) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));

  const submit = async (e: React.FormEvent | null, confirmDuplicateReference = false) => {
    e?.preventDefault();
    setError(null);
    setDuplicate(null);
    if (!Number.isFinite(amountMinor) || amountMinor <= 0) return setError("Enter an amount above zero.");
    setBusy(true);
    const res = await fetch(`/api/sms/students/${data.studentId}/payments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        amountMinor,
        currency,
        method,
        reference: reference.trim() || null,
        invoiceIds: chosen.length ? chosen : null,
        excessToCredit,
        confirmDuplicateReference,
      }),
    });
    setBusy(false);
    const dup = await duplicateReferenceRefusal(res);
    if (dup) return setDuplicate(dup);
    if (!res.ok) return setError(await readApiError(res));
    setDone(await readJson<RecordAcrossResultDto>(res));
    setAmount("");
    setChosen([]);
    setExcessToCredit(false);
    router.refresh();
  };

  return (
    <div className="space-y-4">
      {done && (
        <Card className="border-primary/40">
          <CardHeader>
            <CardTitle className="text-base">{done.status === "POSTED" ? "Payment recorded" : "Payment recorded — waiting for approval"}</CardTitle>
            <CardDescription>
              {done.status === "POSTED"
                ? "Applied as below. The family has been sent one receipt naming each bill."
                : "Nothing moves until a fee approver approves it; where it goes is decided then, by the same rule, against the bills as they are then."}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-1 text-sm">
            {done.lines.map((l) => (
              <p key={l.invoiceId}>
                <span className="font-mono">{l.reference}</span> — {money(l.amountMinor, done.currency)}
              </p>
            ))}
            {done.excessMinor > 0 && <p>{money(done.excessMinor, done.currency)} kept as the pupil&apos;s credit.</p>}
            <p className="pt-1">
              <Link href={`/fees/payments/${done.paymentId}`} className="text-primary hover:underline">Open the payment →</Link>
            </p>
          </CardContent>
        </Card>
      )}

      <form onSubmit={(e) => submit(e)} className="space-y-4">
        {withBills.length > 1 && (
          <div className="space-y-1.5">
            <Label htmlFor="ra-currency">Currency</Label>
            <select
              id="ra-currency"
              value={currency}
              onChange={(e) => { setCurrency(e.target.value); setChosen([]); }}
              className="h-9 rounded-md border border-input bg-background px-3 text-sm"
            >
              {withBills.map((c) => <option key={c.currency} value={c.currency}>{c.currency}</option>)}
            </select>
            <p className="text-xs text-muted-foreground">One payment is in one currency; a bill in another is paid separately.</p>
          </div>
        )}

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Open invoices in {currency}</CardTitle>
            <CardDescription>
              {chosen.length
                ? "Paid in the order you ticked them. Untick all to go back to oldest due first."
                : "Oldest due first. Tick invoices to pay only those, in the order you tick them."}
              {group && group.creditMinor > 0 && ` The pupil already holds ${money(group.creditMinor, currency)} of credit.`}
            </CardDescription>
          </CardHeader>
          <CardContent className="overflow-x-auto p-0">
            <table className="w-full min-w-[36rem] text-sm">
              <thead className="border-b text-left text-xs text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium"><span className="sr-only">Choose</span></th>
                  <th className="px-4 py-2 font-medium">Invoice</th>
                  <th className="px-4 py-2 font-medium">Due</th>
                  <th className="px-4 py-2 text-right font-medium">Still owed</th>
                  <th className="px-4 py-2 text-right font-medium">This payment</th>
                </tr>
              </thead>
              <tbody>
                {invoices.map((i) => {
                  const order = chosen.indexOf(i.id);
                  return (
                    <tr key={i.id} className="border-b border-border last:border-0">
                      <td className="px-4 py-2">
                        <input
                          type="checkbox"
                          aria-label={`Pay ${i.reference}`}
                          checked={order >= 0}
                          onChange={() => toggle(i.id)}
                          className="h-4 w-4"
                        />
                        {order >= 0 && <span className="ml-1 text-xs text-muted-foreground">{order + 1}</span>}
                      </td>
                      <td className="px-4 py-2">
                        <Link href={`/fees/${i.id}`} className="font-mono hover:underline">{i.reference}</Link>
                        {i.pendingMinor > 0 && (
                          <span className="block text-xs text-amber-600 dark:text-amber-400">{money(i.pendingMinor, currency)} awaiting approval</span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2 text-muted-foreground">{shortDate(i.dueDate)}</td>
                      <td className="whitespace-nowrap px-4 py-2 text-right">{money(i.outstandingMinor, currency)}</td>
                      <td className="whitespace-nowrap px-4 py-2 text-right font-medium">
                        {planned.has(i.id) ? money(planned.get(i.id)!, currency) : <span className="text-muted-foreground">—</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </CardContent>
        </Card>

        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
          <div className="space-y-1.5">
            <Label htmlFor="ra-amount">Amount received ({currency})</Label>
            <NumberInput decimals={2} id="ra-amount" value={amount} onChange={(e) => setAmount(e.target.value)} className="w-44" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ra-method">Method</Label>
            <select
              id="ra-method"
              value={method}
              onChange={(e) => setMethod(e.target.value as (typeof METHODS)[number])}
              className="h-9 rounded-md border border-input bg-background px-3 text-sm"
            >
              {METHODS.map((m) => <option key={m} value={m}>{m.replace("_", " ")}</option>)}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ra-ref">Reference (optional)</Label>
            <Input id="ra-ref" value={reference} onChange={(e) => setReference(e.target.value)} maxLength={128} className="w-48" />
          </div>
        </div>

        <p className="text-sm text-muted-foreground">
          {chosen.length ? "The ticked invoices owe" : "Open invoices owe"} {money(owed, currency)} in all.
        </p>

        {plan.excessMinor > 0 && amountMinor > 0 && (
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={excessToCredit} onChange={(e) => setExcessToCredit(e.target.checked)} className="mt-0.5 h-4 w-4" />
            <span>
              {money(plan.excessMinor, currency)} is more than {chosen.length ? "the ticked invoices owe" : "the open invoices owe"}. Keep it as the
              pupil&apos;s credit (it can go on a later bill or be refunded). Leave unticked and the payment is refused — so a mistyped amount is caught.
            </span>
          </label>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={busy || amountMinor <= 0 || (plan.excessMinor > 0 && !excessToCredit)}>
            {busy ? "Recording…" : `Record ${money(Number.isFinite(amountMinor) ? amountMinor : 0, currency)}`}
          </Button>
          {duplicate && (
            <div className="space-y-2 rounded-md border border-amber-500/50 bg-amber-500/5 p-3 text-sm">
              <p>{duplicate}</p>
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => submit(null, true)}>
                It is a different payment — record it
              </Button>
            </div>
          )}
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>
      </form>
    </div>
  );
}
