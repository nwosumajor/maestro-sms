"use client";

// =============================================================================
// The school's default late-work rule for LMS assignments.
// =============================================================================
// Percent off per day late, capped. An assignment can state its own rule; this
// is what "the school's rule" means when it does not. Unset is NO penalty — a
// rule nobody set must never mark a pupil down. Each submission keeps the
// penalty that stood when it was handed in, so changing this never moves a
// mark already earned. Written by `academic.manage` only.
// =============================================================================

import * as React from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { readApiError } from "@/lib/api-error";
import { readJson } from "@/lib/read-json";

import { NumberInput } from "@/components/ui/number-input";
type Policy = { percentPerDay: number | null; maxPercent: number | null };

export function LatePolicyCard({ canManage }: { canManage: boolean }) {
  const [policy, setPolicy] = React.useState<Policy | null>(null);
  const [perDay, setPerDay] = React.useState("");
  const [max, setMax] = React.useState("");
  const [msg, setMsg] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    void (async () => {
      const res = await fetch("/api/sms/lms/late-policy");
      if (!res.ok) return setMsg(await readApiError(res, "The late-work rule could not be loaded."));
      const p = await readJson<Policy>(res);
      setPolicy(p);
      setPerDay(p?.percentPerDay ? String(p.percentPerDay) : "");
      setMax(p?.maxPercent ? String(p.maxPercent) : "");
    })();
  }, []);

  const save = async (clear: boolean) => {
    setBusy(true);
    setMsg(null);
    const body: Policy = clear
      ? { percentPerDay: null, maxPercent: null }
      : { percentPerDay: perDay === "" ? null : Number(perDay), maxPercent: max === "" ? null : Number(max) };
    const res = await fetch("/api/sms/lms/late-policy", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    setBusy(false);
    if (!res.ok) return setMsg(await readApiError(res));
    const p = await readJson<Policy>(res);
    setPolicy(p);
    setPerDay(p?.percentPerDay ? String(p.percentPerDay) : "");
    setMax(p?.maxPercent ? String(p.maxPercent) : "");
    setMsg("Saved. It applies to work handed in from now on.");
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Late homework</CardTitle>
        <CardDescription>
          {policy === null
            ? "Loading…"
            : policy.percentPerDay
              ? `Late work loses ${policy.percentPerDay}% of its mark for each day late, up to ${policy.maxPercent ?? 100}%.`
              : "No school-wide late penalty is set: late work keeps its full mark unless a teacher sets a rule on that assignment."}{" "}
          A day late is counted up — a minute past the deadline is one day. Teachers can set a different rule on an
          assignment, or waive the penalty when marking.
        </CardDescription>
      </CardHeader>
      {canManage && (
        <CardContent className="flex flex-wrap items-end gap-3">
          <div className="space-y-1">
            <Label className="text-xs" htmlFor="late-per-day">% off per day late</Label>
            <NumberInput id="late-per-day" min={0} max={100} className="w-28" value={perDay} onChange={(e) => setPerDay(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label className="text-xs" htmlFor="late-max">At most %</Label>
            <NumberInput id="late-max" min={0} max={100} className="w-28" value={max} onChange={(e) => setMax(e.target.value)} placeholder="100" />
          </div>
          <Button size="sm" disabled={busy || perDay === ""} onClick={() => save(false)}>
            Save rule
          </Button>
          {policy?.percentPerDay ? (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => save(true)}>
              Remove the rule
            </Button>
          ) : null}
        </CardContent>
      )}
      {msg && <p className="px-6 pb-4 text-xs text-muted-foreground">{msg}</p>}
    </Card>
  );
}
