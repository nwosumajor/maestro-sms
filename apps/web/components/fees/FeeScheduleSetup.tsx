"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import type { DocumentNumberingDto, FeeCategoryDto, FeeScheduleOptionsDto, Serialized } from "@sms/types";
import { readApiError } from "@/lib/api-error";
import { readJson } from "@/lib/read-json";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

// `block`: a select is inline, so without it the label above shares its line.
const selectCls = "block h-9 rounded-md border border-input bg-background px-2 text-sm";

async function send(method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`/api/sms/${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** Start a DRAFT schedule — then the detail page adds its items and rules. */
export function FeeScheduleCreateForm({ options }: { options: Serialized<FeeScheduleOptionsDto> }) {
  const router = useRouter();
  const current = options.sessions.find((s) => s.isCurrent) ?? options.sessions[0];
  const [name, setName] = React.useState("");
  const [sessionId, setSessionId] = React.useState(current?.id ?? "");
  const session = options.sessions.find((s) => s.id === sessionId);
  const [termId, setTermId] = React.useState(session?.terms.find((t) => t.isCurrent)?.id ?? "");
  const [dueDate, setDueDate] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  if (options.sessions.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        A schedule belongs to an academic session, and this school has none yet — add one under Calendar first.
      </p>
    );
  }

  return (
    <form
      className="flex flex-wrap items-end gap-3"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        const res = await send("POST", "fees/schedules", { name, sessionId, termId: termId || null, dueDate });
        setBusy(false);
        if (!res.ok) return setError(await readApiError(res));
        const created = await readJson<{ id: string }>(res);
        if (created) router.push(`/fees/schedules/${created.id}`);
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor="fs-name">Name</Label>
        <Input id="fs-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="First term fees 2026/27" className="w-64" maxLength={160} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="fs-session">Session</Label>
        <select id="fs-session" className={selectCls} value={sessionId} onChange={(e) => { setSessionId(e.target.value); setTermId(""); }}>
          {options.sessions.map((s) => <option key={s.id} value={s.id}>{s.name}{s.isCurrent ? " (current)" : ""}</option>)}
        </select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="fs-term">Term</Label>
        <select id="fs-term" className={selectCls} value={termId} onChange={(e) => setTermId(e.target.value)}>
          <option value="">The whole session</option>
          {(session?.terms ?? []).map((t) => <option key={t.id} value={t.id}>{t.name}{t.isCurrent ? " (current)" : ""}</option>)}
        </select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="fs-due">Due date on the bills</Label>
        <Input id="fs-due" type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} className="w-44" />
      </div>
      <Button type="submit" disabled={busy || name.trim().length < 2 || !sessionId || !dueDate}>
        {busy ? "Creating…" : "Create draft"}
      </Button>
      <p className="w-full text-xs text-muted-foreground">Bills are in {options.currency}, the school&apos;s currency.</p>
      {error && <p className="w-full text-sm text-destructive">{error}</p>}
    </form>
  );
}

/** The headings money is reported under. Deactivate rather than delete: a
 *  category on a past bill must still name what it was. */
export function FeeCategoriesCard({ initial, canWrite }: { initial: FeeCategoryDto[]; canWrite: boolean }) {
  const router = useRouter();
  const [code, setCode] = React.useState("");
  const [name, setName] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const act = async (method: string, path: string, body: unknown) => {
    setBusy(true);
    setError(null);
    const res = await send(method, path, body);
    setBusy(false);
    if (!res.ok) return setError(await readApiError(res));
    setCode("");
    setName("");
    router.refresh();
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Fee categories</CardTitle>
        <CardDescription>Every schedule item is filed under one — tuition, boarding, levies — so reports can say where money came from.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {initial.length === 0 ? (
          <p className="text-sm text-muted-foreground">No categories yet{canWrite ? " — add the first one below." : "."}</p>
        ) : (
          <ul className="divide-y text-sm">
            {initial.map((c) => (
              <li key={c.id} className="flex items-center justify-between py-1.5">
                <span className={c.active ? "" : "text-muted-foreground line-through"}>
                  {c.name} <span className="font-mono text-xs text-muted-foreground">{c.code}</span>
                </span>
                {canWrite && (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => act("PATCH", `fees/categories/${c.id}`, { active: !c.active })}>
                    {c.active ? "Deactivate" : "Reactivate"}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {canWrite && (
          <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void act("POST", "fees/categories", { code, name }); }}>
            <Input aria-label="Category code" placeholder="CODE" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} className="w-32 font-mono" maxLength={24} />
            <Input aria-label="Category name" placeholder="Name (e.g. Boarding)" value={name} onChange={(e) => setName(e.target.value)} className="w-56" maxLength={120} />
            <Button size="sm" type="submit" disabled={busy || !code.trim() || !name.trim()}>Add category</Button>
          </form>
        )}
        {error && <p className="text-sm text-destructive">{error}</p>}
      </CardContent>
    </Card>
  );
}

/** The school's invoice numbering (`INV-2026-000123`). Changing the prefix
 *  never renumbers an existing bill, and the count carries on. */
export function InvoiceNumberingCard({ initial, canWrite }: { initial: DocumentNumberingDto; canWrite: boolean }) {
  const [state, setState] = React.useState(initial);
  const [prefix, setPrefix] = React.useState(initial.prefix);
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<string | null>(null);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Invoice numbers</CardTitle>
        <CardDescription>
          Every new bill takes the next number in the school&apos;s own sequence, which restarts each year. Next: <span className="font-mono">{state.nextNumber}</span>
        </CardDescription>
      </CardHeader>
      {canWrite && (
        <CardContent>
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setMsg(null);
              const res = await send("PUT", "fees/numbering", { prefix });
              setBusy(false);
              if (!res.ok) return setMsg(await readApiError(res));
              const next = await readJson<DocumentNumberingDto>(res);
              if (next) {
                setState(next);
                setMsg("Saved — existing invoices keep their numbers.");
              }
            }}
          >
            <div className="space-y-1.5">
              <Label htmlFor="num-prefix">Prefix</Label>
              <Input id="num-prefix" value={prefix} onChange={(e) => setPrefix(e.target.value.toUpperCase())} className="w-28 font-mono" maxLength={8} />
            </div>
            <Button size="sm" type="submit" disabled={busy || prefix === state.prefix}>Save prefix</Button>
          </form>
          {msg && <p className="mt-2 text-sm text-muted-foreground">{msg}</p>}
        </CardContent>
      )}
    </Card>
  );
}
