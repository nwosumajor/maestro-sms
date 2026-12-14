"use client";

import { useChoice } from "@/lib/use-choice";
import * as React from "react";
import { useRouter } from "next/navigation";
import {
  FEE_ELIGIBILITY_KINDS,
  FEE_ELIGIBILITY_LABELS,
  type FeeEligibilityKindValue,
  type FeeEligibilityRuleDto,
  type FeeGenerationRunDto,
  type FeeScheduleDetailDto,
  type FeeScheduleOptionsDto,
  type Serialized,
} from "@sms/types";
import { readApiError } from "@/lib/api-error";
import { readJson } from "@/lib/read-json";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useFormat } from "@/components/shell/RegionProvider";

import { NumberInput } from "@/components/ui/number-input";
type Detail = Serialized<FeeScheduleDetailDto>;
type Options = Serialized<FeeScheduleOptionsDto>;
// `block`: a select is inline, so without it the label above shares its line.
const selectCls = "block h-9 rounded-md border border-input bg-background px-2 text-sm";

/** One request at a time, the server's reason on failure, a refresh on success. */
function useAction() {
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const run = React.useCallback(
    async (method: string, path: string, body?: unknown): Promise<Response | null> => {
      setBusy(true);
      setError(null);
      const res = await fetch(`/api/sms/${path}`, {
        method,
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      setBusy(false);
      if (!res.ok) {
        setError(await readApiError(res));
        return null;
      }
      router.refresh();
      return res;
    },
    [router],
  );
  return { busy, error, run, setError };
}

/** Pick the value a rule names — a class, a pupil, a route, a level, a stream. */
function RuleForm({
  options,
  onAdd,
  busy,
}: {
  options: Options;
  onAdd: (kind: FeeEligibilityKindValue, value: string | null) => void;
  busy: boolean;
}) {
  const [kind, setKind] = React.useState<FeeEligibilityKindValue>("CLASS");
  const [value, setValue] = React.useState("");
  const levels = [...new Set(options.classes.map((c) => c.level).filter((l): l is number => l != null))].sort((a, b) => a - b);
  const streams = [...new Set(options.classes.map((c) => c.stream).filter((s): s is string => !!s))].sort();
  const needsValue = kind === "CLASS" || kind === "LEVEL" || kind === "STREAM" || kind === "STUDENT";
  const picker = (() => {
    switch (kind) {
      case "CLASS":
        return options.classes.map((c) => ({ id: c.id, label: c.name }));
      case "LEVEL":
        return levels.map((l) => ({ id: String(l), label: `Level ${l}` }));
      case "STREAM":
        return streams.map((s) => ({ id: s, label: s }));
      case "ROUTE":
        return [{ id: "", label: "Any route" }, ...options.routes.map((r) => ({ id: r.id, label: r.name }))];
      case "STUDENT":
        return options.pupils.map((u) => ({ id: u.id, label: u.name }));
      default:
        return null;
    }
  })();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select aria-label="Who" className={selectCls} value={kind} onChange={(e) => { setKind(e.target.value as FeeEligibilityKindValue); setValue(""); }}>
        {FEE_ELIGIBILITY_KINDS.map((k) => <option key={k} value={k}>{FEE_ELIGIBILITY_LABELS[k]}</option>)}
      </select>
      {picker && (
        picker.length === 0 && needsValue ? (
          <span className="text-xs text-muted-foreground">The school has none to choose from.</span>
        ) : (
          <select aria-label="Which" className={`${selectCls} max-w-64`} value={value} onChange={(e) => setValue(e.target.value)}>
            {needsValue && <option value="">Choose…</option>}
            {picker.map((o) => <option key={o.id || "any"} value={o.id}>{o.label}</option>)}
          </select>
        )
      )}
      <Button size="sm" variant="outline" disabled={busy || (needsValue && !value)} onClick={() => { onAdd(kind, value || null); setValue(""); }}>
        Add rule
      </Button>
    </div>
  );
}

function RuleChips({ rules, editable, onRemove, busy }: { rules: Serialized<FeeEligibilityRuleDto>[]; editable: boolean; onRemove: (id: string) => void; busy: boolean }) {
  if (rules.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-1.5">
      {rules.map((r) => (
        <li key={r.id} className="flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs">
          <span>{FEE_ELIGIBILITY_LABELS[r.kind]}{r.valueLabel && r.kind !== "BOARDING" && r.kind !== "NEW_STUDENT" ? `: ${r.valueLabel}` : ""}</span>
          {editable && (
            <button type="button" aria-label="Remove rule" disabled={busy} className="text-muted-foreground hover:text-destructive" onClick={() => onRemove(r.id)}>×</button>
          )}
        </li>
      ))}
    </ul>
  );
}

/** An item's amount, changed in place while the schedule is a draft. */
function AmountEditor({ amountMinor, currency, busy, onSave }: { amountMinor: number; currency: string; busy: boolean; onSave: (minor: number) => void }) {
  const { money, minorFrom, majorFrom } = useFormat();
  const [editing, setEditing] = React.useState(false);
  const [value, setValue] = React.useState(String(majorFrom(amountMinor, currency)));
  if (!editing) {
    return (
      <button type="button" className="tabular-nums underline decoration-dotted" title="Change the amount" onClick={() => setEditing(true)}>
        {money(amountMinor, currency)}
      </button>
    );
  }
  return (
    <form className="flex items-center gap-1" onSubmit={(e) => { e.preventDefault(); onSave(minorFrom(value, currency)); }}>
      <NumberInput decimals={2} aria-label={`Amount (${currency})`} value={value} onChange={(e) => setValue(e.target.value)} className="h-8 w-28" autoFocus />
      <Button size="sm" type="submit" disabled={busy || !(Number(value) > 0)}>Save</Button>
      <Button size="sm" type="button" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
    </form>
  );
}

/** Name, due date and description — a draft's own details. */
export function FeeScheduleDetailsForm({ schedule }: { schedule: Detail }) {
  const { busy, error, run } = useAction();
  const [name, setName] = React.useState(schedule.name);
  const [dueDate, setDueDate] = React.useState(schedule.dueDate.slice(0, 10));
  const [description, setDescription] = React.useState(schedule.description ?? "");
  if (!schedule.can.edit) return null;
  const changed = name !== schedule.name || dueDate !== schedule.dueDate.slice(0, 10) || description !== (schedule.description ?? "");
  return (
    <details className="rounded-md border p-3 text-sm">
      <summary className="cursor-pointer">Edit name, due date or description</summary>
      <form
        className="mt-3 flex flex-wrap items-end gap-3"
        onSubmit={(e) => { e.preventDefault(); void run("PATCH", `fees/schedules/${schedule.id}`, { name, dueDate, description: description || null }); }}
      >
        <div className="space-y-1.5"><Label htmlFor="fd-name">Name</Label><Input id="fd-name" value={name} onChange={(e) => setName(e.target.value)} className="w-64" maxLength={160} /></div>
        <div className="space-y-1.5"><Label htmlFor="fd-due">Due date</Label><Input id="fd-due" type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} className="w-44" /></div>
        <div className="space-y-1.5"><Label htmlFor="fd-desc">Description</Label><Input id="fd-desc" value={description} onChange={(e) => setDescription(e.target.value)} className="w-72" maxLength={2000} /></div>
        <Button size="sm" type="submit" disabled={busy || !changed || name.trim().length < 2 || !dueDate}>Save</Button>
      </form>
      {error && <p className="mt-2 text-destructive">{error}</p>}
    </details>
  );
}

/** The schedule's items and rules — editable only while it is a DRAFT. */
export function FeeScheduleItems({ schedule, options }: { schedule: Detail; options: Options | null }) {
  const { money, minorFrom } = useFormat();
  const { busy, error, run } = useAction();
  const editable = schedule.can.edit && !!options;
  const [categoryId, setCategoryId] = useChoice(options?.categories.map((x) => x.id));
  const [name, setName] = React.useState("");
  const [amount, setAmount] = React.useState("");
  const [mandatory, setMandatory] = React.useState(true);
  const [refundable, setRefundable] = React.useState(true);
  const scheduleRules = schedule.rules.filter((r) => !r.scheduleItemId);
  const base = `fees/schedules/${schedule.id}`;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Who the schedule reaches</CardTitle>
        <CardDescription>
          No rule here means every pupil on roll. Several rules mean anyone matching any of them.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <RuleChips rules={scheduleRules} editable={editable} busy={busy} onRemove={(id) => run("DELETE", `${base}/rules/${id}`)} />
        {scheduleRules.length === 0 && <p className="text-sm text-muted-foreground">Every pupil on roll.</p>}
        {editable && options && <RuleForm options={options} busy={busy} onAdd={(kind, value) => run("POST", `${base}/rules`, { kind, value })} />}
      </CardContent>

      <CardHeader className="border-t">
        <CardTitle className="text-base">Items</CardTitle>
        <CardDescription>
          A <strong>required</strong> item is charged to everyone the schedule reaches unless its own rules narrow it. An <strong>optional</strong> item is charged only to the pupils its rules name.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {schedule.items.length === 0 && <p className="text-sm text-muted-foreground">No items yet.</p>}
        <ul className="divide-y">
          {schedule.items.map((it) => {
            const rules = schedule.rules.filter((r) => r.scheduleItemId === it.id);
            return (
              <li key={it.id} className="space-y-2 py-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div>
                    <span className="font-medium">{it.name}</span>
                    <span className="ml-2 text-xs text-muted-foreground">
                      {it.categoryName} · {it.mandatory ? "required" : "optional"}{it.refundable ? "" : " · not refundable"}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    {editable ? (
                      <AmountEditor
                        key={`${it.id}-${it.amountMinor}`}
                        amountMinor={it.amountMinor}
                        currency={schedule.currency}
                        busy={busy}
                        onSave={(amountMinor) => run("PATCH", `${base}/items/${it.id}`, { amountMinor })}
                      />
                    ) : (
                      <span className="tabular-nums">{money(it.amountMinor, schedule.currency)}</span>
                    )}
                    {editable && (
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => run("DELETE", `${base}/items/${it.id}`)}>Remove</Button>
                    )}
                  </div>
                </div>
                <RuleChips rules={rules} editable={editable} busy={busy} onRemove={(id) => run("DELETE", `${base}/rules/${id}`)} />
                {editable && options && (
                  <details className="text-sm">
                    <summary className="cursor-pointer text-xs text-muted-foreground">Narrow who pays this item</summary>
                    <div className="mt-2">
                      <RuleForm options={options} busy={busy} onAdd={(kind, value) => run("POST", `${base}/rules`, { scheduleItemId: it.id, kind, value })} />
                    </div>
                  </details>
                )}
              </li>
            );
          })}
        </ul>
        {editable && options && (
          <form
            className="flex flex-wrap items-end gap-3 border-t pt-4"
            onSubmit={async (e) => {
              e.preventDefault();
              const ok = await run("POST", `${base}/items`, {
                categoryId,
                name,
                amountMinor: minorFrom(amount, schedule.currency),
                mandatory,
                refundable,
                sortOrder: schedule.items.length,
              });
              if (ok) { setName(""); setAmount(""); setMandatory(true); setRefundable(true); }
            }}
          >
            <div className="space-y-1.5">
              <Label htmlFor="it-cat">Category</Label>
              <select id="it-cat" className={selectCls} value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
                {options.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="it-name">Item</Label>
              <Input id="it-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Tuition" className="w-48" maxLength={200} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="it-amount">Amount ({schedule.currency})</Label>
              <NumberInput decimals={2} id="it-amount" value={amount} onChange={(e) => setAmount(e.target.value)} className="w-32" />
            </div>
            <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={mandatory} onChange={(e) => setMandatory(e.target.checked)} /> Required</label>
            <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={refundable} onChange={(e) => setRefundable(e.target.checked)} /> Refundable</label>
            <Button type="submit" size="sm" disabled={busy || !categoryId || !name.trim() || !(Number(amount) > 0)}>Add item</Button>
          </form>
        )}
        {error && <p className="text-sm text-destructive">{error}</p>}
      </CardContent>
    </Card>
  );
}

/** The buttons that move a schedule along — drawn from what the SERVER says
 *  this caller may do (`can`), never re-derived here. */
export function FeeScheduleActions({ schedule }: { schedule: Detail }) {
  const router = useRouter();
  const { busy, error, run } = useAction();
  const [issue, setIssue] = React.useState(true);
  const base = `fees/schedules/${schedule.id}`;
  const sentBack = schedule.status === "UNDER_REVIEW" && schedule.approvalState === "REVISION_REQUESTED";
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {schedule.can.submit && <Button size="sm" disabled={busy} onClick={() => run("POST", `${base}/submit`)}>Submit for approval</Button>}
        {schedule.can.takeBack && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => run("POST", `${base}/take-back`)}>Take back to edit</Button>
        )}
        {schedule.can.reopen && <Button size="sm" variant="outline" disabled={busy} onClick={() => run("POST", `${base}/reopen`)}>Reopen (needs approving again)</Button>}
        {(schedule.can.publish || schedule.can.generate) && (
          <label className="flex items-center gap-1.5 text-sm">
            <input type="checkbox" checked={issue} onChange={(e) => setIssue(e.target.checked)} />
            Issue the bills now and tell families
          </label>
        )}
        {schedule.can.publish && (
          <Button size="sm" disabled={busy} onClick={() => run("POST", `${base}/publish`, { issue })}>
            {busy ? "Publishing…" : "Publish and raise invoices"}
          </Button>
        )}
        {schedule.can.generate && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => run("POST", `${base}/generate`, { issue })}>
            {busy ? "Working…" : "Bill anyone not yet billed"}
          </Button>
        )}
        {schedule.can.newVersion && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={async () => {
              const res = await run("POST", `${base}/new-version`);
              const next = res ? await readJson<{ id: string }>(res) : null;
              if (next?.id) router.push(`/fees/schedules/${next.id}`);
            }}
          >
            Change it (new version)
          </Button>
        )}
      </div>
      {schedule.status === "DRAFT" && !schedule.can.submit && schedule.problems.length > 0 && (
        <ul className="list-disc pl-5 text-sm text-muted-foreground">
          {schedule.problems.map((p) => <li key={p}>{p}</li>)}
        </ul>
      )}
      {sentBack && <p className="text-sm text-muted-foreground">The approver sent this back — see their comment under Approvals, take it back, change it and submit again.</p>}
      {(schedule.can.publish || schedule.can.generate) && !issue && (
        <p className="text-xs text-muted-foreground">The bills will be drafts — invisible to families until issued from Fees.</p>
      )}
      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>
  );
}

/** Each generation run: what it billed, and every pupil it did NOT, with why. */
export function FeeGenerationRuns({ runs, currency }: { runs: Serialized<FeeGenerationRunDto>[]; currency: string }) {
  const { dateTime } = useFormat();
  if (runs.length === 0) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Generation runs</CardTitle>
        <CardDescription>A run can be repeated safely — nobody is billed twice. In {currency}.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {runs.map((r) => (
          <div key={r.id} className="rounded-md border p-3 text-sm">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span>
                <strong>{r.status === "COMPLETED" ? "Completed" : r.status === "RUNNING" ? "Running" : "Failed"}</strong>
                {" · "}{dateTime(r.startedAt)}{r.startedByName ? ` by ${r.startedByName}` : ""}{r.issue ? " · issued" : " · drafts"}
              </span>
              <span className="tabular-nums">{r.created} billed · {r.skipped} not billed · {r.failed} failed (of {r.studentsTotal} in scope)</span>
            </div>
            {r.error && <p className="mt-1 text-destructive">{r.error}</p>}
            {(r.skippedDetail.length > 0 || r.failedDetail.length > 0) && (
              <details className="mt-2">
                <summary className="cursor-pointer text-xs text-muted-foreground">Who was not billed, and why</summary>
                <ul className="mt-2 space-y-0.5 text-xs">
                  {[...r.failedDetail, ...r.skippedDetail].map((x) => (
                    <li key={`${x.studentId}-${x.reason}`}><span className="font-medium">{x.name}</span> — {x.reason}</li>
                  ))}
                </ul>
                {r.detailTruncated && <p className="mt-1 text-xs text-muted-foreground">The list above is the first part; the counts are exact.</p>}
              </details>
            )}
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
