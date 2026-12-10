"use client";

import { useFormat } from "@/components/shell/RegionProvider";
import { interpretApiError, readApiError } from "@/lib/api-error";
import { sendWithStepUp } from "@/lib/stepup";
import { readJson } from "@/lib/read-json";

// =============================================================================
// CompensationPanel — recurring pay components on one employee (client island)
// =============================================================================
// hr.write REQUESTS allowances & deductions and their removal; a DIFFERENT
// hr.salary.approve holder decides each one (never the requester, never the
// employee — finding F11), and nothing reaches payroll until then. Payroll runs
// snapshot what was active, so history never rewrites. The DECISION re-confirms
// the password (step-up); the shared sender handles it. The API is authoritative.
// =============================================================================

import type { PayComponentDto, Serialized } from "@sms/types";
import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

import { NumberInput } from "@/components/ui/number-input";
type Component = Serialized<PayComponentDto>;


async function req(method: string, path: string, body?: unknown) {
  const res = await fetch(`/api/sms${path}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const raw = await res.text();
  const data = raw ? JSON.parse(raw) : null;
  if (res.ok) return { ok: true as const, data };
  const j = data as { message?: string | string[] } | null;
  const error = interpretApiError(res.status, Array.isArray(j?.message) ? j.message.join(", ") : j?.message);
  return { ok: false as const, error };
}

const STATUS_LABEL: Partial<Record<Component["status"], string>> = {
  PENDING_ADD: "awaiting approval — not paid yet",
  PENDING_REMOVAL: "removal awaiting approval — still paid",
};

export function CompensationPanel({
  userId,
  initial,
  canWrite,
  canApprove,
  currentUserId,
}: {
  userId: string;
  initial: Component[];
  canWrite: boolean;
  canApprove: boolean;
  currentUserId: string;
}) {
  const ownPay = userId === currentUserId;
  // The SCHOOL's currency and locale, not the platform's — this used to be a
  // module-level `naira()` that hard-coded ₦, en-NG and a divide by 100.
  const { money, minorFrom, region } = useFormat();
  const router = useRouter();
  const [items, setItems] = React.useState<Component[]>(initial);
  const [kind, setKind] = React.useState("ALLOWANCE");
  const [name, setName] = React.useState("");
  const [amount, setAmount] = React.useState("");
  const [err, setErr] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  async function refresh() {
    const r = await req("GET", `/hr/employees/${userId}/components`);
    if (r.ok) setItems(r.data as Component[]);
    router.refresh();
  }

  // The shared sender prompts for step-up only when the server asks (the
  // decision does). The server's own words on refusal — it knows the reason.
  async function send(method: "POST" | "DELETE", path: string, body?: unknown, done?: () => void) {
    setBusy(true);
    setErr(null);
    const res = await sendWithStepUp(method, path.replace(/^\//, ""), body);
    setBusy(false);
    if (!res.ok) {
      setErr(await readApiError(res));
      return;
    }
    await readJson(res);
    done?.();
    void refresh();
  }

  async function add() {
    const minor = minorFrom(amount);
    if (!name.trim() || !(minor > 0)) return;
    await send("POST", `/hr/employees/${userId}/components`, { kind, name: name.trim(), amountMinor: minor }, () => {
      setName("");
      setAmount("");
    });
  }

  const remove = (id: string) => send("DELETE", `/hr/components/${id}`);
  const decide = (id: string, approve: boolean) => send("POST", `/hr/components/${id}/decide`, { approve });

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Pay components</CardTitle>
        <CardDescription>
          Recurring monthly allowances (add to gross) and deductions (after tax). Every addition or removal is a
          request that a second person approves before payroll applies it; past runs keep their snapshot.
          {ownPay && " This is your own pay, so you cannot request or decide changes here."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {canWrite && !ownPay && (
        <div className="flex flex-wrap items-end gap-2">
          <select
            aria-label="Kind"
            className="h-9 rounded-md border border-input bg-background px-2 text-sm"
            value={kind}
            onChange={(e) => setKind(e.target.value)}
          >
            <option value="ALLOWANCE">Allowance</option>
            <option value="DEDUCTION">Deduction</option>
          </select>
          <Input className="w-40" placeholder="Name (e.g. Housing)" value={name} onChange={(e) => setName(e.target.value)} />
          <NumberInput decimals={2}
            className="w-32"
            min="0"
            placeholder={`${region.currency} / month`}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
          <Button size="sm" onClick={add} disabled={busy || !name.trim() || !amount}>
            Request
          </Button>
        </div>
        )}

        {items.length === 0 ? (
          <p className="text-sm text-muted-foreground">No components — payroll uses the basic salary only.</p>
        ) : (
          <ul className="space-y-1">
            {items.map((c) => (
              <li key={c.id} className="flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm">
                <Badge variant={c.kind === "ALLOWANCE" ? "default" : "secondary"}>
                  {c.kind === "ALLOWANCE" ? "+" : "−"} {c.kind.toLowerCase()}
                </Badge>
                <span className="font-medium">{c.name}</span>
                {STATUS_LABEL[c.status] && <Badge variant="outline">{STATUS_LABEL[c.status]}</Badge>}
                <span className="ml-auto tabular-nums">{money(c.amountMinor)}/mo</span>
                {c.status !== "ACTIVE" && canApprove && !ownPay && c.requestedById !== currentUserId && (
                  <>
                    <Button size="sm" variant="outline" className="h-7" disabled={busy} onClick={() => decide(c.id, true)}>
                      Approve
                    </Button>
                    <Button size="sm" variant="ghost" className="h-7" disabled={busy} onClick={() => decide(c.id, false)}>
                      Reject
                    </Button>
                  </>
                )}
                {c.status !== "ACTIVE" && c.requestedById === currentUserId && (
                  <span className="text-xs text-muted-foreground">awaiting a second person</span>
                )}
                {c.status === "PENDING_ADD" && c.requestedById === currentUserId && (
                  <Button size="sm" variant="ghost" className="h-7" disabled={busy} onClick={() => remove(c.id)}>
                    Withdraw
                  </Button>
                )}
                {c.status === "ACTIVE" && canWrite && !ownPay && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-destructive"
                    aria-label={`Request removal of ${c.name}`}
                    title="Request removal — a second person approves"
                    disabled={busy}
                    onClick={() => remove(c.id)}
                  >
                    ✕
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {err && <p className="text-sm text-destructive">{err}</p>}
      </CardContent>
    </Card>
  );
}
