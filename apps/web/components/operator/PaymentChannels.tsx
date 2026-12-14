"use client";

import { readApiError } from "@/lib/api-error";
import { sendWithStepUp } from "@/lib/stepup";
import * as React from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { sendSms } from "@/components/game/play-ui";
import { useFormat } from "@/components/shell/RegionProvider";

type Channel = string;
type Labels = Record<Channel, { name: string; comingSoon: string }>;
type Stranded = { id: string; name: string; currency: string };
type Readiness = { channel: string; enabled: boolean; configured: boolean; missing: string | null };
type Health = Record<string, { ok: boolean; at: string; detail: string }>;

/**
 * The platform's payment switchboard.
 *
 * Deliberately states the blast radius on the screen rather than in a runbook:
 * which rails are live, which are advertised as "coming soon" to payers, and —
 * the part that costs money if it is wrong — which live schools would be left
 * with no way to take payment at all.
 */
export function PaymentChannels({
  initialEnabled,
  all,
  labels,
  initialStranded,
  readiness,
  health,
}: {
  initialEnabled: Channel[];
  all: Channel[];
  labels: Labels;
  initialStranded: Stranded[];
  readiness: Readiness[];
  /** Last result of the DAILY check — the only line here that reflects reality
   *  over time rather than configuration at this instant. */
  health: Health;
}) {
  const { dateTime } = useFormat();
  const [enabled, setEnabled] = React.useState<Channel[]>(initialEnabled);
  // What the SERVER holds. The status on each row follows this, never the
  // switch: a switch flicked and not saved changes nothing for any payer, and
  // showing it as "on" was how the old table read as on/off/coming-soon at once.
  const [saved, setSaved] = React.useState<Channel[]>(initialEnabled);
  const [stranded, setStranded] = React.useState<Stranded[]>(initialStranded);
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<string | null>(null);
  const [needsForce, setNeedsForce] = React.useState(false);
  // Per-channel connection results. A present key is not a working key, and the
  // difference is otherwise discovered by a parent at checkout.
  const [tested, setTested] = React.useState<Record<string, { ok: boolean; detail: string } | "testing">>({});

  const test = async (c: Channel) => {
    setTested((t) => ({ ...t, [c]: "testing" }));
    const res = await sendSms<{ ok: boolean; detail: string }>("POST", `operator/payment-channels/${c}/test`);
    setTested((t) => ({
      ...t,
      [c]: res.ok && res.data ? res.data : { ok: false, detail: res.error ?? "The test could not be run." },
    }));
  };

  const toggle = (c: Channel) => {
    setNeedsForce(false);
    setMsg(null);
    setEnabled((prev) => (prev.includes(c) ? prev.filter((x) => x !== c) : [...prev, c]));
  };

  const save = async (force: boolean) => {
    setBusy(true);
    setMsg(null);
    // Step-up: switching a payment rail asks for the password again.
    // sendWithStepUp opens the prompt on the API's 403 and retries; a plain
    // send here left the owner looking at "step-up required" with no way on.
    const res = await sendWithStepUp("PUT", "operator/payment-channels", { enabled, force });
    setBusy(false);
    if (!res.ok) {
      const error = await readApiError(res);
      setMsg(error);
      // The server refuses a stranding change once; the operator may overrule
      // it, but only after being told exactly who it affects.
      if (/no way to take payment/i.test(error)) setNeedsForce(true);
      return;
    }
    const body = (await res.json().catch(() => null)) as { stranded?: Stranded[] } | null;
    setStranded(body?.stranded ?? []);
    setSaved(enabled);
    setNeedsForce(false);
    setMsg("Saved. Payers can now use only the channels marked Live.");
  };

  const ready = React.useMemo(
    () => Object.fromEntries(readiness.map((r) => [r.channel, r])) as Record<string, Readiness>,
    [readiness],
  );
  const [checking, setChecking] = React.useState(false);
  const runHealth = async () => {
    setChecking(true);
    const res = await sendSms("POST", "operator/payment-channels/health/run");
    setChecking(false);
    setMsg(res.ok ? "Health check run. Reload to see the updated status." : res.error);
  };
  const dirty = JSON.stringify([...enabled].sort()) !== JSON.stringify([...saved].sort());
  const liveCount = all.filter((c) => statusOf(c).kind === "LIVE").length;

  /** ONE status per channel, from the SAVED state — exactly one of three. */
  function statusOf(c: Channel): { kind: "LIVE" | "BROKEN" | "OFF"; text: string } {
    if (!saved.includes(c)) {
      return { kind: "OFF", text: `Payers cannot use it. They see: \u201C${labels[c]?.comingSoon ?? "Coming soon."}\u201D` };
    }
    if (ready[c] && !ready[c].configured) {
      return { kind: "BROKEN", text: `Switched on, but every payment will fail: ${ready[c].missing} is not set.` };
    }
    if (health?.[c] && !health[c].ok) {
      return { kind: "BROKEN", text: `Switched on, but the last check (${dateTime(health[c].at)}) failed: ${health[c].detail}` };
    }
    return {
      kind: "LIVE",
      text: health?.[c] ? `Payers can use it now. Last check ${dateTime(health[c].at)}: healthy.` : "Payers can use it now.",
    };
  }
  const PILL = {
    LIVE: { label: "Live", cls: "border-emerald-600/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" },
    BROKEN: { label: "On — not working", cls: "border-destructive/50 bg-destructive/10 text-destructive" },
    OFF: { label: "Off · payers see \u201Ccoming soon\u201D", cls: "border-border bg-muted text-muted-foreground" },
  } as const;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Payment channels</CardTitle>
        <CardDescription>
          Which rails the platform will <strong>start</strong> a charge on, for school fees and for its own
          subscription billing. Switching one off never affects money already taken — webhooks, returns and the
          reconciliation sweeps keep settling every channel, so a payment made a minute before you save here
          still lands on the invoice.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* What the three states mean, once, instead of a badge per row that
            had to be decoded. */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
          <span><span className={`mr-1 rounded-full border px-2 py-0.5 ${PILL.LIVE.cls}`}>Live</span>payers can pay with it</span>
          <span><span className={`mr-1 rounded-full border px-2 py-0.5 ${PILL.BROKEN.cls}`}>On — not working</span>switched on but payments fail; fix it</span>
          <span><span className={`mr-1 rounded-full border px-2 py-0.5 ${PILL.OFF.cls}`}>Off</span>hidden from payers, shown to them as &ldquo;coming soon&rdquo;</span>
        </div>
        <p className="text-sm">
          <strong>{liveCount}</strong> of {all.length} channel{all.length === 1 ? "" : "s"} live.
        </p>

        <div className="divide-y divide-border rounded-md border border-border">
          {all.map((c) => {
            const on = enabled.includes(c);
            const changed = on !== saved.includes(c);
            const st = statusOf(c);
            const t = tested[c];
            return (
              <div key={c} className="flex flex-wrap items-center justify-between gap-3 px-3 py-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">{labels[c]?.name ?? c}</span>
                    <span className={`rounded-full border px-2 py-0.5 text-xs font-medium ${PILL[st.kind].cls}`}>{PILL[st.kind].label}</span>
                    {changed && (
                      <span className="rounded-full border border-amber-500/50 bg-amber-500/10 px-2 py-0.5 text-xs text-amber-700 dark:text-amber-400">
                        Unsaved — turns {on ? "ON" : "OFF"} when you press Save
                      </span>
                    )}
                  </div>
                  <p className={`text-xs ${st.kind === "BROKEN" ? "text-destructive" : "text-muted-foreground"}`}>{st.text}</p>
                  {/* The RESULT of talking to the gateway: the only line that
                      reflects reality rather than configuration. */}
                  {t && t !== "testing" && (
                    <p className={`text-xs ${t.ok ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"}`}>
                      Connection test: {t.ok ? "✓ " : "✗ "}{t.detail}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-3">
                  <Button type="button" size="sm" variant="outline" disabled={t === "testing"} onClick={() => void test(c)}>
                    {t === "testing" ? "Testing…" : "Test connection"}
                  </Button>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={on}
                    aria-label={`${labels[c]?.name ?? c}: ${on ? "on" : "off"}`}
                    onClick={() => toggle(c)}
                    className="flex items-center gap-2 text-sm font-medium"
                  >
                    <span className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${on ? "bg-emerald-600" : "bg-muted-foreground/40"}`}>
                      <span className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${on ? "translate-x-5" : "translate-x-0.5"}`} />
                    </span>
                    <span className="w-7 text-left">{on ? "On" : "Off"}</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        {stranded.length > 0 && (
          <Alert variant="destructive">
            <AlertTitle>
              {stranded.length} live school{stranded.length === 1 ? "" : "s"} cannot take payment
            </AlertTitle>
            <AlertDescription>
              No enabled rail can settle their billing currency:{" "}
              {stranded.map((s) => `${s.name} (${s.currency})`).join(", ")}. They will be unable to collect fees
              until a rail that covers them is switched on.
            </AlertDescription>
          </Alert>
        )}

        {msg && (
          <p className={needsForce ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>{msg}</p>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={busy || !dirty || enabled.length === 0} onClick={() => save(false)}>
            {busy ? "Saving…" : dirty ? "Save changes" : "No changes to save"}
          </Button>
          {/* The same check that runs daily. Here so the owner can confirm a fix
              immediately rather than waiting for tomorrow's sweep. */}
          <Button size="sm" variant="outline" disabled={checking} onClick={() => void runHealth()}>
            {checking ? "Checking…" : "Run health check now"}
          </Button>
          {needsForce && (
            <Button size="sm" variant="destructive" disabled={busy} onClick={() => save(true)}>
              Apply anyway
            </Button>
          )}
          {enabled.length === 0 && (
            <span className="text-xs text-destructive">
              At least one channel must stay on, or nobody can pay.
            </span>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
