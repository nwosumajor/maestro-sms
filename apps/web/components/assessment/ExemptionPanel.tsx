"use client";

// =============================================================================
// ExemptionPanel — grant or withdraw an integrity accommodation
// =============================================================================
// The control that was missing. /help tells a pupil "if you use assistive
// technology, ask your teacher for an exemption" and tells the teacher to
// "grant exemptions for students using assistive technology"; until now there
// was nowhere to do it, so the pupil asked and the teacher had no answer.
//
// Wording matters here more than usual. This is a disability accommodation, not
// a disciplinary lever: it is described as switching monitoring OFF for a pupil
// who needs their own tools, never as "trusting" or "excusing" them.
// =============================================================================

import * as React from "react";
import { useFormat } from "@/components/shell/RegionProvider";
import type { IntegrityExemptionDto, Serialized } from "@sms/types";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { sendSms } from "@/components/game/play-ui";


type Row = Serialized<IntegrityExemptionDto>;

export function ExemptionPanel({
  studentId,
  studentName,
  initial,
  canWrite,
}: {
  studentId: string;
  studentName: string;
  initial: Row[] | null;
  canWrite: boolean;
}) {
  // Dates follow the SCHOOL's timezone, not the platform's.
  const { shortDate } = useFormat();
  const [rows, setRows] = React.useState<Row[] | null>(initial);
  const [reason, setReason] = React.useState("");
  // What the accommodation GIVES. Two separate things: a pupil who needs longer
  // is not thereby one whose assistive technology trips the monitoring.
  const [extra, setExtra] = React.useState(0);
  const [monitoringOff, setMonitoringOff] = React.useState(true);
  // FOR ONE ASSESSMENT, OR ALL. The server always took an `assessmentId` and no
  // screen could send one. The choice is HELD here, not re-derived from the
  // search results: choosing clears the query, which clears the results.
  const [paper, setPaper] = React.useState<{ id: string; title: string } | null>(null);
  const [query, setQuery] = React.useState("");
  const [found, setFound] = React.useState<{ items: Array<{ id: string; title: string; className: string | null }>; total: number } | null>(null);
  const [searchFailed, setSearchFailed] = React.useState(false);
  React.useEffect(() => {
    const q = query.trim();
    setFound(null);
    setSearchFailed(false);
    if (q.length < 2) return;
    let live = true;
    const t = setTimeout(async () => {
      const res = await fetch(`/api/sms/assessments?q=${encodeURIComponent(q)}`, { cache: "no-store" }).catch(() => null);
      if (!live) return;
      if (!res?.ok) return setSearchFailed(true);
      setFound((await res.json()) as { items: Array<{ id: string; title: string; className: string | null }>; total: number });
    }, 300);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [query]);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const refresh = async () => {
    // sendSms is for MUTATIONS; a plain fetch through the same BFF prefix for the
    // re-read. A failed refresh leaves `rows` null, which renders as "could not
    // load" rather than as "no accommodation".
    const res = await fetch(`/api/sms/integrity/exemptions?studentId=${studentId}`, { cache: "no-store" });
    setRows(res.ok ? ((await res.json()) as Row[]) : null);
  };

  const grant = async () => {
    setBusy(true);
    setError(null);
    const res = await sendSms("POST", "integrity/exemptions", { studentId, assessmentId: paper?.id ?? null, reason, extraTimePercent: extra, monitoringExempt: monitoringOff });
    if (res.ok) {
      setReason("");
      setExtra(0);
      setMonitoringOff(true);
      setPaper(null);
      setQuery("");
      await refresh();
    } else {
      setError(res.error);
    }
    setBusy(false);
  };

  const revoke = async (id: string) => {
    setBusy(true);
    setError(null);
    const res = await sendSms("DELETE", `integrity/exemptions/${id}`, {});
    if (res.ok) await refresh();
    else setError(res.error);
    setBusy(false);
  };

  const active = (rows ?? []).filter((r) => r.active);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Assessment accommodations</CardTitle>
        <CardDescription>
          Two things {studentName} may need, chosen separately. Extra time makes their timed papers run longer than the
          rest of the class&rsquo;s. Switching monitoring off turns paste-blocking and focus tracking off, for a pupil
          who uses assistive technology — a screen reader, speech-to-text or a switch device — because those tools trip
          the monitoring simply by being used.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* A failed read must not read as "no accommodation" — a teacher would
            conclude the pupil has none and leave the monitoring on. */}
        {rows === null ? (
          <p className="text-sm text-destructive">
            Could not load accommodations. This is a failure to load, not a report that there are none — please
            refresh before deciding.
          </p>
        ) : active.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No accommodation in place. Timing and monitoring apply to {studentName} as they do to the rest of the class.
          </p>
        ) : (
          <ul className="space-y-2">
            {active.map((r) => (
              <li key={r.id} className="rounded-lg border border-border bg-card p-3 text-sm">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="font-medium">
                      {r.assessmentTitle ? `For "${r.assessmentTitle}"` : "All assessments"}
                    </p>
                    {/* WHAT it gives, before why: two rows that read alike must
                        not hide that one of them leaves monitoring on. */}
                    <p className="mt-0.5">
                      {[r.extraTimePercent > 0 ? `${r.extraTimePercent}% extra time` : null, r.monitoringExempt ? "monitoring off" : null]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                    <p className="mt-0.5 text-muted-foreground">{r.reason}</p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Granted by {r.grantedByName} on {shortDate(r.createdAt)}
                    </p>
                  </div>
                  {canWrite && (
                    <Button variant="outline" size="sm" disabled={busy} onClick={() => revoke(r.id)}>
                      Withdraw
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}

        {canWrite && (
          <div className="space-y-2 border-t border-border pt-4">
            <label htmlFor="exemption-reason" className="text-sm font-medium">
              Grant an accommodation
            </label>
            <input
              id="exemption-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Why it is needed — e.g. uses speech-to-text"
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              maxLength={500}
            />
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
              <label className="flex items-center gap-2">
                Extra time
                <select
                  value={extra}
                  onChange={(e) => setExtra(Number(e.target.value))}
                  className="h-8 rounded-md border border-input bg-background px-2"
                >
                  <option value={0}>None</option>
                  <option value={10}>10%</option>
                  <option value={25}>25%</option>
                  <option value={50}>50%</option>
                  <option value={100}>100%</option>
                </select>
              </label>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={monitoringOff} onChange={(e) => setMonitoringOff(e.target.checked)} />
                Switch monitoring off
              </label>
            </div>
            <div className="space-y-1 text-sm">
              {paper ? (
                <p>
                  For <span className="font-medium">&ldquo;{paper.title}&rdquo;</span> only.{" "}
                  <button type="button" className="underline" onClick={() => setPaper(null)}>
                    Make it all assessments
                  </button>
                </p>
              ) : (
                <>
                  <label htmlFor="exemption-paper">Applies to every assessment. To limit it to one, search for it:</label>
                  <input
                    id="exemption-paper"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Assessment title"
                    className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm"
                    maxLength={200}
                  />
                  {searchFailed && <p className="text-xs text-destructive">Could not search assessments. Try again.</p>}
                  {found && found.items.length === 0 && <p className="text-xs text-muted-foreground">No assessment you can see matches that.</p>}
                  {found && found.items.length > 0 && (
                    <ul className="rounded-md border border-border">
                      {found.items.slice(0, 8).map((a) => (
                        <li key={a.id}>
                          <button
                            type="button"
                            className="w-full px-3 py-1.5 text-left hover:bg-muted"
                            onClick={() => {
                              setPaper({ id: a.id, title: a.title });
                              setQuery("");
                            }}
                          >
                            {a.title}
                            {a.className ? <span className="text-muted-foreground"> · {a.className}</span> : null}
                          </button>
                        </li>
                      ))}
                      {found.total > 8 && (
                        <li className="px-3 py-1.5 text-xs text-muted-foreground">
                          Showing 8 of {found.total}. Type more of the title to narrow it.
                        </li>
                      )}
                    </ul>
                  )}
                </>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              Extra time applies from now, including to a paper already under way. It does not reopen a paper that has
              already been handed in.
            </p>
            <p className="text-xs text-muted-foreground">
              Recorded against your name and kept even after it is withdrawn, so the decision can be reviewed later.
            </p>
            <Button onClick={grant} disabled={busy || reason.trim().length < 3 || (extra === 0 && !monitoringOff)}>
              {busy ? "Saving…" : paper ? "Grant for this assessment" : "Grant for all assessments"}
            </Button>
            {error && <p className="text-sm text-destructive">{error}</p>}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
