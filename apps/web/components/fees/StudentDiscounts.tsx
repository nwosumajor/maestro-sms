"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import {
  STUDENT_DISCOUNT_LABELS,
  STUDENT_DISCOUNT_PRICING,
  STUDENT_DISCOUNT_TYPES,
  studentDiscountProblems,
  type DiscountPupilSearchDto,
  type Serialized,
  type StudentDiscountDto,
  type StudentDiscountOptionsDto,
  type StudentDiscountTypeValue,
} from "@sms/types";
import { useFormat } from "@/components/shell/RegionProvider";
import { minorFrom } from "@/lib/format";
import { readApiError } from "@/lib/api-error";
import { readJson } from "@/lib/read-json";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

import { NumberInput } from "@/components/ui/number-input";
// `block`: a select is inline, so without it the label above shares its line.
const selectCls = "block h-9 rounded-md border border-input bg-background px-2 text-sm";

async function send(path: string, body: unknown): Promise<Response> {
  return fetch(`/api/sms/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

/** Percent as typed ("12.5") → basis points (1250). Integers only — no floats
 *  reach the API. */
function toBasisPoints(v: string): number | null {
  const m = /^\s*(\d{1,3})(?:\.(\d{1,2}))?\s*$/.exec(v);
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
}

/**
 * Request a standing discount. It is checked against the school's records
 * (a sibling needs a shared guardian, a staff child a guardian on the staff)
 * and then waits for a DIFFERENT fee approver under Approvals.
 */
export function StudentDiscountRequestForm({ options }: { options: Serialized<StudentDiscountOptionsDto> }) {
  const router = useRouter();
  const current = options.sessions.find((s) => s.isCurrent) ?? options.sessions[0];
  const [pupilQuery, setPupilQuery] = React.useState("");
  // Held in state, not re-derived from the filtered list — choosing must not
  // make the choice disappear when the search box changes.
  const [pupil, setPupil] = React.useState<{ id: string; name: string } | null>(null);
  const [type, setType] = React.useState<StudentDiscountTypeValue>("SIBLING");
  const [priceBy, setPriceBy] = React.useState<"AMOUNT" | "PERCENT">("PERCENT");
  const [amount, setAmount] = React.useState("");
  const [percent, setPercent] = React.useState("");
  const [cap, setCap] = React.useState("");
  const [sessionId, setSessionId] = React.useState(current?.id ?? "");
  const session = options.sessions.find((s) => s.id === sessionId);
  const [termId, setTermId] = React.useState("");
  const [categoryId, setCategoryId] = React.useState("");
  const [staffUserId, setStaffUserId] = React.useState("");
  const [reason, setReason] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [done, setDone] = React.useState<string | null>(null);

  const pricing = STUDENT_DISCOUNT_PRICING[type];
  const mode = pricing === "EITHER" ? priceBy : pricing;
  // Searched ON THE SERVER, 250 ms after typing stops: the form used to carry
  // the whole roll on every page load. The server caps the answer and says how
  // many matched, so a short list never pretends to be everyone.
  const [found, setFound] = React.useState<Serialized<DiscountPupilSearchDto> | null>(null);
  React.useEffect(() => {
    const q = pupilQuery.trim();
    if (!q) {
      setFound(null);
      return;
    }
    const ctl = new AbortController();
    const t = setTimeout(async () => {
      try {
        const res = await fetch(`/api/sms/fees/discounts/pupils?q=${encodeURIComponent(q)}`, { signal: ctl.signal });
        if (res.ok) setFound(await readJson<Serialized<DiscountPupilSearchDto>>(res));
      } catch {
        /* aborted by the next keystroke */
      }
    }, 250);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [pupilQuery]);

  if (options.sessions.length === 0) {
    return <p className="text-sm text-muted-foreground">A discount belongs to an academic session, and this school has none yet — add one under Calendar first.</p>;
  }

  const body = {
    studentId: pupil?.id ?? "",
    discountType: type,
    amountMinor: mode === "AMOUNT" && amount ? minorFrom(amount, options.currency) : null,
    percentBp: mode === "PERCENT" ? toBasisPoints(percent) : null,
    maxAmountMinor: mode === "PERCENT" && cap ? minorFrom(cap, options.currency) : null,
    categoryId: categoryId || null,
    sessionId,
    termId: termId || null,
    reason: reason.trim(),
    staffUserId: type === "STAFF_CHILD" && staffUserId ? staffUserId : null,
  };
  const problems = studentDiscountProblems(body);

  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        setDone(null);
        const res = await send("fees/discounts", body);
        setBusy(false);
        if (!res.ok) return setError(await readApiError(res));
        setDone(`Requested for ${pupil?.name}. It now waits for a different fee approver under Approvals.`);
        setPupil(null);
        setPupilQuery("");
        setAmount("");
        setPercent("");
        setCap("");
        setReason("");
        router.refresh();
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor="sd-pupil">Pupil</Label>
        {pupil ? (
          <div className="flex items-center gap-2 text-sm">
            <span className="font-medium">{pupil.name}</span>
            <Button type="button" size="sm" variant="ghost" onClick={() => setPupil(null)}>Change</Button>
          </div>
        ) : (
          <>
            <Input id="sd-pupil" value={pupilQuery} onChange={(e) => setPupilQuery(e.target.value)} placeholder="Type a name" className="w-72" />
            {pupilQuery.trim() && found && (
              <ul className="max-h-48 w-72 overflow-auto rounded-md border text-sm">
                {found.items.length === 0 ? (
                  <li className="px-3 py-1.5 text-muted-foreground">No pupil on roll matches.</li>
                ) : (
                  found.items.map((p) => (
                    <li key={p.id}>
                      <button type="button" className="w-full px-3 py-1.5 text-left hover:bg-muted" onClick={() => { setPupil(p); setPupilQuery(""); }}>
                        {p.name}
                      </button>
                    </li>
                  ))
                )}
                {found.total > found.items.length && (
                  <li className="px-3 py-1.5 text-xs text-muted-foreground">
                    {found.total - found.items.length} more match — keep typing to narrow.
                  </li>
                )}
              </ul>
            )}
          </>
        )}
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="sd-type">Kind</Label>
          <select id="sd-type" className={selectCls} value={type} onChange={(e) => setType(e.target.value as StudentDiscountTypeValue)}>
            {STUDENT_DISCOUNT_TYPES.map((t) => (
              <option key={t} value={t}>
                {t === "FIXED" ? "Discount — an amount" : t === "PERCENT" ? "Discount — a percentage" : STUDENT_DISCOUNT_LABELS[t]}
              </option>
            ))}
          </select>
        </div>
        {pricing === "EITHER" && (
          <div className="space-y-1.5">
            <Label htmlFor="sd-by">Priced as</Label>
            <select id="sd-by" className={selectCls} value={priceBy} onChange={(e) => setPriceBy(e.target.value as "AMOUNT" | "PERCENT")}>
              <option value="PERCENT">A percentage</option>
              <option value="AMOUNT">An amount off each bill</option>
            </select>
          </div>
        )}
        {mode === "AMOUNT" && (
          <div className="space-y-1.5">
            <Label htmlFor="sd-amount">Amount off each bill ({options.currency})</Label>
            <NumberInput decimals={2} id="sd-amount" min="0" value={amount} onChange={(e) => setAmount(e.target.value)} className="w-40" />
          </div>
        )}
        {mode === "PERCENT" && (
          <>
            <div className="space-y-1.5">
              <Label htmlFor="sd-pct">Percent</Label>
              <NumberInput decimals={2} id="sd-pct" value={percent} onChange={(e) => setPercent(e.target.value)} placeholder="10" className="w-24" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="sd-cap">At most, per bill ({options.currency}, optional)</Label>
              <NumberInput decimals={2} id="sd-cap" min="0" value={cap} onChange={(e) => setCap(e.target.value)} className="w-40" />
            </div>
          </>
        )}
        {mode === "FULL" && <p className="pb-2 text-sm text-muted-foreground">A waiver is the whole of every line it reaches.</p>}
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="sd-session">Session</Label>
          <select id="sd-session" className={selectCls} value={sessionId} onChange={(e) => { setSessionId(e.target.value); setTermId(""); }}>
            {options.sessions.map((s) => <option key={s.id} value={s.id}>{s.name}{s.isCurrent ? " (current)" : ""}</option>)}
          </select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="sd-term">Term</Label>
          <select id="sd-term" className={selectCls} value={termId} onChange={(e) => setTermId(e.target.value)}>
            <option value="">Every term of the session</option>
            {(session?.terms ?? []).map((t) => <option key={t.id} value={t.id}>{t.name}{t.isCurrent ? " (current)" : ""}</option>)}
          </select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="sd-cat">Applies to</Label>
          <select id="sd-cat" className={selectCls} value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
            <option value="">Every item on the bill</option>
            {options.categories.filter((c) => c.active).map((c) => <option key={c.id} value={c.id}>Only {c.name}</option>)}
          </select>
        </div>
        {type === "STAFF_CHILD" && (
          <div className="space-y-1.5">
            <Label htmlFor="sd-staff">Staff member (if not linked as the guardian)</Label>
            <select id="sd-staff" className={selectCls} value={staffUserId} onChange={(e) => setStaffUserId(e.target.value)}>
              <option value="">— a guardian on record is staff —</option>
              {options.staff.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </div>
        )}
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="sd-reason">Reason (the approver decides on this; it is not printed on the bill)</Label>
        <Input id="sd-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} className="w-full max-w-xl" />
      </div>

      <p className="text-xs text-muted-foreground">
        Applied to every bill a fee schedule generates for this pupil in that period, once approved. Bills already raised are not changed —
        correct one of those with a discount or waiver on the invoice itself (a credit note). Amounts are in {options.currency}; a bill in
        another currency is never converted.
      </p>
      {pupil && problems.length > 0 && <p className="text-sm text-muted-foreground">{problems.join(" ")}</p>}
      <Button type="submit" disabled={busy || !pupil || problems.length > 0}>{busy ? "Requesting…" : "Request discount"}</Button>
      {error && <p className="text-sm text-destructive">{error}</p>}
      {done && <p className="text-sm text-emerald-600 dark:text-emerald-400">{done}</p>}
    </form>
  );
}

/** End an active discount, or withdraw one the approver sent back. Both take
 *  a reason; neither touches a bill already raised. */
export function StudentDiscountActions({ discount }: { discount: Serialized<StudentDiscountDto> }) {
  const router = useRouter();
  const { shortDate } = useFormat();
  const [open, setOpen] = React.useState<"end" | "withdraw" | null>(null);
  const [reason, setReason] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  if (!discount.can.end && !discount.can.withdraw) {
    return discount.endedAt ? <span className="text-xs text-muted-foreground">{shortDate(discount.endedAt)}</span> : null;
  }
  if (!open) {
    return (
      <span className="inline-flex gap-1.5">
        {discount.can.end && <Button size="sm" variant="outline" onClick={() => setOpen("end")}>End</Button>}
        {discount.can.withdraw && <Button size="sm" variant="outline" onClick={() => setOpen("withdraw")}>Withdraw</Button>}
      </span>
    );
  }
  return (
    <form
      className="flex flex-wrap items-center justify-end gap-1.5"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        const res = await send(`fees/discounts/${discount.id}/${open}`, { reason: reason.trim() });
        setBusy(false);
        if (!res.ok) return setError(await readApiError(res));
        setOpen(null);
        router.refresh();
      }}
    >
      <Input aria-label="Reason" placeholder="Reason" value={reason} onChange={(e) => setReason(e.target.value)} className="h-8 w-48" maxLength={500} />
      <Button size="sm" type="submit" disabled={busy || reason.trim().length < 3}>{open === "end" ? "End it" : "Withdraw it"}</Button>
      <Button size="sm" type="button" variant="ghost" onClick={() => setOpen(null)}>Cancel</Button>
      {error && <p className="w-full text-right text-xs text-destructive">{error}</p>}
    </form>
  );
}
