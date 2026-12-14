"use client";

import type { FeeItemDto, IdNameDto, Serialized } from "@sms/types";
import { StudentPicker } from "@/components/people/StudentPicker";
import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { money } from "@/lib/format";
import { useFormat } from "@/components/shell/RegionProvider";
import { readApiError } from "@/lib/api-error";

import { QuantityStepper } from "@/components/ui/quantity-stepper";
import { NumberInput } from "@/components/ui/number-input";
type Student = Serialized<IdNameDto>;
type FeeItem = Serialized<FeeItemDto>;
interface Line { description: string; amountMajor: string; quantity: number }

export function FeesAdmin({ students, items }: { students: Student[]; items: FeeItem[] }) {
  const router = useRouter();
  const [tab, setTab] = React.useState<"invoice" | "catalog">("invoice");

  // --- new invoice ---
  const [studentId, setStudentId] = React.useState("") /* a person is CHOSEN, never pre-filled: a default pupil is how a bill or a file lands on the wrong child */;
  const [dueDate, setDueDate] = React.useState("");
  // Currency defaults to the SCHOOL's, not the platform's. A school billing in
  // pounds could previously only raise naira invoices — the option was not there.
  const { region, money: fmtMoney, minorFrom, majorFrom } = useFormat();
  const [currency, setCurrency] = React.useState(region.currency);
  // Scaled by the SELECTED currency, not by 100 — this form can raise a USD or
  // a franc invoice, and a franc has no centime. `* 100` here stored a hundred
  // times what the bursar typed, on the same screen that displayed the total
  // back to them correctly.
  const toMinor = (major: string) => minorFrom(major, currency);
  const [lines, setLines] = React.useState<Line[]>([{ description: "", amountMajor: "", quantity: 1 }]);
  const [invBusy, setInvBusy] = React.useState(false);
  const [invMsg, setInvMsg] = React.useState<string | null>(null);

  const total = lines.reduce((n, l) => n + toMinor(l.amountMajor) * l.quantity, 0);
  const setLine = (i: number, patch: Partial<Line>) =>
    setLines((xs) => xs.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));
  const prefill = (i: number, itemId: string) => {
    const it = items.find((x) => x.id === itemId);
    // The catalogue item carries its OWN currency; prefill in that scale.
    if (it) setLine(i, { description: it.name, amountMajor: String(majorFrom(it.amountMinor, it.currency ?? currency)) });
  };

  const createInvoice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!studentId || !dueDate) { setInvMsg("Pick a student and due date."); return; }
    setInvBusy(true); setInvMsg(null);
    const res = await fetch("/api/sms/invoices", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        studentId,
        dueDate,
        currency,
        lines: lines
          .filter((l) => l.description && toMinor(l.amountMajor) > 0)
          .map((l) => ({ description: l.description, amountMinor: toMinor(l.amountMajor), quantity: l.quantity })),
      }),
    });
    setInvBusy(false);
    if (!res.ok) { setInvMsg(await readApiError(res)); return; }
    setInvMsg("Invoice created as DRAFT. Open it to issue.");
    setLines([{ description: "", amountMajor: "", quantity: 1 }]);
    router.refresh();
  };

  // --- new fee item ---
  const [fiName, setFiName] = React.useState("");
  const [fiAmount, setFiAmount] = React.useState("");
  const [fiBusy, setFiBusy] = React.useState(false);

  const createItem = async (e: React.FormEvent) => {
    e.preventDefault();
    setFiBusy(true);
    const res = await fetch("/api/sms/fees/items", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: fiName, amountMinor: minorFrom(fiAmount, region.currency) }),
    });
    setFiBusy(false);
    if (res.ok) { setFiName(""); setFiAmount(""); router.refresh(); }
  };

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-2">
          <button onClick={() => setTab("invoice")} className={tabCls(tab === "invoice")}>New invoice</button>
          <button onClick={() => setTab("catalog")} className={tabCls(tab === "catalog")}>Fee catalog</button>
        </div>
        <CardDescription>
          {tab === "invoice" ? "Bill a student. The invoice starts as a draft." : "Reusable fee items to prefill invoice lines."}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {tab === "invoice" ? (
          <form onSubmit={createInvoice} className="space-y-3">
            <div className="flex flex-col gap-3 sm:flex-row">
              <div className="space-y-1.5">
                <Label htmlFor="inv-student">Student</Label>
                {/* Searched, not enumerated: the roster list is bounded, so a
    dropdown built from it would silently omit people. */}
<StudentPicker value={studentId} onChange={(id) => setStudentId(id)} seed={students} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="inv-due">Due date</Label>
                <Input id="inv-due" type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} className="w-44" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="inv-ccy">Currency</Label>
                {/* The school's own currency first, then the two the payment rails
                    settle: NGN → Paystack, USD → Stripe. A school billing in a third
                    currency can still RAISE the invoice; only online settlement is
                    limited to those two, which is a gateway fact, not a display one. */}
                <select id="inv-ccy" value={currency} onChange={(e) => setCurrency(e.target.value)}
                  className="h-9 rounded-md border border-input bg-background px-2 text-sm">
                  {[...new Set([region.currency, "NGN", "USD"])].map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
              </div>
            </div>

            <div className="space-y-2">
              <Label>Line items</Label>
              {lines.map((l, i) => (
                <div key={i} className="flex flex-wrap items-center gap-2">
                  {items.length > 0 && (
                    <select aria-label="Fee item from the catalogue" onChange={(e) => prefill(i, e.target.value)} defaultValue=""
                      className="h-9 rounded-md border border-input bg-background px-2 text-xs text-muted-foreground">
                      <option value="" disabled>From catalog…</option>
                      {items.map((it) => <option key={it.id} value={it.id}>{it.name}</option>)}
                    </select>
                  )}
                  <Input placeholder="Description" value={l.description} onChange={(e) => setLine(i, { description: e.target.value })} className="min-w-[10rem] flex-1" />
                  <NumberInput decimals={2} placeholder="Amount" value={l.amountMajor} onChange={(e) => setLine(i, { amountMajor: e.target.value })} className="w-28" />
                  <QuantityStepper value={l.quantity} onChange={(n) => setLine(i, { quantity: n })} label={`Quantity for line ${i + 1}`} />
                  {lines.length > 1 && (
                    <Button type="button" size="sm" variant="ghost" aria-label={`Remove invoice line ${i + 1}`} onClick={() => setLines((xs) => xs.filter((_, idx) => idx !== i))}>✕</Button>
                  )}
                </div>
              ))}
              <Button type="button" size="sm" variant="outline" onClick={() => setLines((xs) => [...xs, { description: "", amountMajor: "", quantity: 1 }])}>
                + Add line
              </Button>
            </div>

            <div className="flex items-center justify-between">
              <span className="text-sm text-muted-foreground">Total: <strong>{money(total, currency)}</strong></span>
              <Button type="submit" disabled={invBusy}>{invBusy ? "Creating…" : "Create invoice"}</Button>
            </div>
            {invMsg && <p className="text-sm text-muted-foreground">{invMsg}</p>}
          </form>
        ) : (
          <div className="space-y-4">
            <div className="space-y-1">
              {items.length === 0 ? (
                <p className="text-sm text-muted-foreground">No fee items yet.</p>
              ) : (
                items.map((it) => (
                  <div key={it.id} className="flex items-center justify-between border-b border-border py-1.5 text-sm last:border-0">
                    <span>{it.name}</span>
                    <span className="text-muted-foreground">{money(it.amountMinor, it.currency)}</span>
                  </div>
                ))
              )}
            </div>
            <form onSubmit={createItem} className="flex flex-wrap items-end gap-2">
              <div className="space-y-1.5">
                <Label htmlFor="fi-name">Name</Label>
                <Input id="fi-name" value={fiName} onChange={(e) => setFiName(e.target.value)} placeholder="Tuition — Term 1" className="w-56" required />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="fi-amount">Amount (₦)</Label>
                <NumberInput decimals={2} id="fi-amount" value={fiAmount} onChange={(e) => setFiAmount(e.target.value)} className="w-32" required />
              </div>
              <Button type="submit" disabled={fiBusy}>{fiBusy ? "Adding…" : "Add item"}</Button>
            </form>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function tabCls(active: boolean) {
  return (
    "rounded-md px-3 py-1.5 text-sm font-medium transition-colors " +
    (active ? "bg-primary/10 text-primary" : "text-muted-foreground hover:bg-accent")
  );
}
