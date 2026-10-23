"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { FEE_QUERY_CATEGORIES, FEE_QUERY_CATEGORY_LABELS, FEE_QUERY_MESSAGE_MAX } from "@sms/types";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { readApiError } from "@/lib/api-error";

/**
 * "Report a problem" on a bill (finance stage 8c): a family's question goes to
 * the finance office, who answer in the thread it opens. Optionally about one
 * payment on the bill. Collapsed until asked for — most visits are not a problem.
 */
export function ReportProblemForm({ invoiceId, payments }: { invoiceId: string; payments: Array<{ id: string; label: string }> }) {
  const router = useRouter();
  const [open, setOpen] = React.useState(false);
  const [category, setCategory] = React.useState<string>(FEE_QUERY_CATEGORIES[0]);
  const [paymentId, setPaymentId] = React.useState("");
  const [message, setMessage] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  if (!open) {
    return (
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        Report a problem with this bill
      </Button>
    );
  }
  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await fetch("/api/sms/fees/queries", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ invoiceId, ...(paymentId ? { paymentId } : {}), category, message: message.trim() }),
    });
    if (!res.ok) {
      setBusy(false);
      return setError(await readApiError(res));
    }
    const q = (await res.json()) as { id: string };
    router.push(`/fees/queries/${q.id}`);
  };
  return (
    <form onSubmit={send} className="space-y-3 rounded-md border border-border p-4">
      <div className="space-y-1">
        <Label htmlFor="fq-category">What is wrong?</Label>
        <select id="fq-category" value={category} onChange={(e) => setCategory(e.target.value)} className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm">
          {FEE_QUERY_CATEGORIES.map((c) => (
            <option key={c} value={c}>{FEE_QUERY_CATEGORY_LABELS[c]}</option>
          ))}
        </select>
      </div>
      {payments.length > 0 && (
        <div className="space-y-1">
          <Label htmlFor="fq-payment">About a payment? (optional)</Label>
          <select id="fq-payment" value={paymentId} onChange={(e) => setPaymentId(e.target.value)} className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm">
            <option value="">The bill as a whole</option>
            {payments.map((p) => (
              <option key={p.id} value={p.id}>{p.label}</option>
            ))}
          </select>
        </div>
      )}
      <div className="space-y-1">
        <Label htmlFor="fq-message">Tell the school what happened</Label>
        <Textarea id="fq-message" value={message} onChange={(e) => setMessage(e.target.value)} rows={4} maxLength={FEE_QUERY_MESSAGE_MAX} placeholder="For example: I paid by card on 3 October and the bill still shows the full amount owing." />
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={busy || message.trim().length < 5}>{busy ? "Sending…" : "Send to the finance office"}</Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
      </div>
    </form>
  );
}
