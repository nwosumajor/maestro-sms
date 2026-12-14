"use client";

import { useChoice } from "@/lib/use-choice";
import * as React from "react";
import Link from "next/link";
import type { FamilyBillsDto, Serialized } from "@sms/types";
import { Button } from "@/components/ui/button";
import { readApiError } from "@/lib/api-error";
import { useFormat } from "@/components/shell/RegionProvider";

type Bill = Serialized<FamilyBillsDto>["bills"][number];

/**
 * Pay several of a child's bills in ONE checkout (finance stage 8b). One
 * currency at a time — a card is charged in one — and the bills are paid in the
 * order shown, oldest due first. What each one costs is what its own checkout
 * would charge; money already recorded and awaiting the school's approval is
 * shown beside it, never taken off silently.
 */
export function PayBillsForm({ studentId, bills, max }: { studentId: string; bills: Bill[]; max: number }) {
  const { money, shortDate } = useFormat();
  const currencies = [...new Set(bills.map((b) => b.currency))];
  const [currency, setCurrency] = useChoice(currencies);
  const inCurrency = bills.filter((b) => b.currency === currency);
  const [chosen, setChosen] = React.useState<Set<string>>(() => new Set(inCurrency.slice(0, max).map((b) => b.invoiceId)));
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<string | null>(null);
  // ONE key per intention to pay: a double click sends the same key and gets
  // the same checkout back. A different selection is a different intention.
  const keyRef = React.useRef<string | null>(null);
  const pick = (next: Set<string>) => {
    keyRef.current = null;
    setChosen(next);
  };
  const switchCurrency = (c: string) => {
    setCurrency(c);
    pick(new Set(bills.filter((b) => b.currency === c).slice(0, max).map((b) => b.invoiceId)));
  };
  const selected = inCurrency.filter((b) => chosen.has(b.invoiceId));
  const total = selected.reduce((n, b) => n + b.toPayMinor, 0);

  const pay = async () => {
    setBusy(true);
    setMsg(null);
    keyRef.current ??= crypto.randomUUID();
    // One bill is that bill's own checkout; several are one checkout across them.
    const res =
      selected.length === 1
        ? await fetch(`/api/sms/invoices/${selected[0].invoiceId}/pay/init`, { method: "POST", headers: { "Idempotency-Key": keyRef.current } })
        : await fetch(`/api/sms/students/${studentId}/pay/init`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "Idempotency-Key": keyRef.current },
            body: JSON.stringify({ invoiceIds: selected.map((b) => b.invoiceId) }),
          });
    if (res.ok) {
      const data = (await res.json()) as { authorizationUrl: string; feeMinor?: number; chargedMinor?: number };
      if (data.feeMinor && data.feeMinor > 0 && data.chargedMinor) {
        setMsg(`Includes a ${money(data.feeMinor, currency)} platform convenience fee — total ${money(data.chargedMinor, currency)}. Redirecting…`);
      }
      window.location.href = data.authorizationUrl;
      return;
    }
    setBusy(false);
    keyRef.current = null;
    setMsg(await readApiError(res, "Online payment is not available for these bills — pay each from its own page."));
  };

  if (bills.length === 0) return <p className="text-sm text-muted-foreground">Nothing to pay — every bill is settled.</p>;

  return (
    <div className="space-y-4">
      {currencies.length > 1 && (
        <fieldset className="flex flex-wrap gap-3 text-sm">
          <legend className="mb-1 text-xs text-muted-foreground">One checkout is one currency.</legend>
          {currencies.map((c) => (
            <label key={c} className="flex items-center gap-2">
              <input type="radio" name="currency" value={c} checked={c === currency} onChange={() => switchCurrency(c)} />
              {c}
            </label>
          ))}
        </fieldset>
      )}
      <ul className="divide-y divide-border rounded-md border border-border">
        {inCurrency.map((b) => {
          const on = chosen.has(b.invoiceId);
          const full = !on && chosen.size >= max;
          return (
            <li key={b.invoiceId} className="flex items-start justify-between gap-3 px-4 py-3">
              <label className="flex items-start gap-3">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={on}
                  disabled={full || busy}
                  onChange={() => {
                    const next = new Set(chosen);
                    if (on) next.delete(b.invoiceId);
                    else next.add(b.invoiceId);
                    pick(next);
                  }}
                />
                <span>
                  <Link href={`/fees/${b.invoiceId}`} className="font-medium hover:underline">{b.reference}</Link>
                  <span className="block text-xs text-muted-foreground">
                    due {shortDate(b.dueOn)}
                    {b.paidMinor > 0 ? ` · ${money(b.paidMinor, b.currency)} paid` : ""}
                    {b.pendingMinor > 0 ? ` · ${money(b.pendingMinor, b.currency)} being confirmed by the school` : ""}
                  </span>
                </span>
              </label>
              <span className="whitespace-nowrap tabular-nums">{money(b.toPayMinor, b.currency)}</span>
            </li>
          );
        })}
      </ul>
      {inCurrency.length > max && <p className="text-xs text-muted-foreground">At most {max} bills in one checkout — pay the rest in another.</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={pay} disabled={busy || selected.length === 0}>
          {busy ? "Starting…" : selected.length === 0 ? "Choose a bill" : `Pay ${selected.length} bill${selected.length === 1 ? "" : "s"} — ${money(total, currency)}`}
        </Button>
        {msg && <span className="text-sm text-muted-foreground">{msg}</span>}
      </div>
      <p className="text-xs text-muted-foreground">Paid in the order shown, oldest due first. Each bill is marked paid when the card payment arrives.</p>
    </div>
  );
}
