"use client";

// What each scheduled job last did, and whether it is still doing it.
//
// The three states this has to keep apart, because they look identical from a
// log file and only one of them is fine:
//
//   RAN, found nothing   — normal. "0 billed" is a real answer.
//   LATE                 — ran once, and not since. The scheduler has stopped.
//   NEVER RAN            — not wired up at all, or has never fired since deploy.
//
// The whole reason this page exists is that the platform could not tell them
// apart. So the wording never says "0" on its own: it says what the job found,
// or says plainly that it has not run.

import * as React from "react";
import { useRouter } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useFormat } from "@/components/shell/RegionProvider";
import { sendSms } from "@/components/game/play-ui";
import { hasPermission, type Permission } from "@/lib/permissions";

export type JobStatus = {
  key: string;
  label: string;
  everyMinutes: number;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastOk: boolean | null;
  lastTrigger: string | null;
  lastSummary: unknown;
  lastError: string | null;
  overdue: boolean;
  neverRun: boolean;
  runsInDay: number;
  expectedInDay: number;
  overrunning: boolean;
  /** Items the last run could not process. A run that skipped four schools
   *  still reports lastOk: true — this is the only signal that says otherwise. */
  lastFailed: number | null;
  /** Work that was DUE and that the last run did not reach, because it hit its
   *  own batch cap. A capped sweep reports the same clean line whether nothing
   *  is waiting or a hundred thousand rows are — this is what tells them apart. */
  lastBacklog: number | null;
  manual?: {
    path: string;
    permission: string;
    /** PLATFORM = the fleet; SCHOOL = one tenant, pressed from its own page;
     *  CALLER = the fleet for a platform operator, the presser's own school for
     *  anyone else. See SCHEDULED_JOBS for why the third exists. */
    scope: "PLATFORM" | "SCHOOL" | "CALLER";
    where?: string;
  };
};

const cadence = (m: number) =>
  m >= 1440 ? `every ${Math.round(m / 1440)} day${m >= 2880 ? "s" : ""}` : `every ${m} min`;

/** The job's own result object, as a sentence a person can read. */
function summarise(s: unknown): string {
  if (s == null || typeof s !== "object") return "—";
  const entries = Object.entries(s as Record<string, unknown>).filter(
    ([, v]) => typeof v === "number" || typeof v === "string",
  );
  if (entries.length === 0) return "nothing to report";
  const line = entries.map(([k, v]) => `${k} ${v}`).join(", ");
  // A DRY RUN's counters are what it WOULD have done. Read bare, "recorded 1,
  // held 2" says the opposite of what happened, so it is said first.
  return (s as { dryRun?: unknown }).dryRun === true ? `DRY RUN — nothing written, nobody told. Would have: ${line}` : line;
}

/** One line per settlement a dry run previewed, to set beside the provider's dashboard. */
function previewLines(s: unknown): string[] {
  const preview = (s as { preview?: unknown } | null)?.preview;
  if (!Array.isArray(preview)) return [];
  return preview.map((raw) => {
    const p = raw as {
      providerSettlementId: string; outcome: string; holdReason?: string; schoolId: string | null; currency: string;
      settledOn: string | null; reportedTotalMinor: number | null; lines?: number; matchCounts?: Record<string, number>; totalIs?: string;
    };
    const matched = p.matchCounts ? Object.entries(p.matchCounts).map(([k, n]) => `${k} ${n}`).join(" ") : "";
    return [
      `${p.providerSettlementId} (${p.settledOn ?? "no date"}, ${p.currency})`,
      p.outcome === "HOLD" ? `HOLD: ${p.holdReason ?? "?"}` : "RECORD",
      p.schoolId ? `school ${p.schoolId.slice(0, 8)}` : "no school",
      p.lines != null ? `${p.lines} ${p.lines === 1 ? "charge" : "charges"}` : "",
      matched,
      p.totalIs ? `total is ${p.totalIs}` : p.reportedTotalMinor == null ? "no total reported" : "",
    ]
      .filter(Boolean)
      .join(" · ");
  });
}

export function JobsTable({ jobs, permissions }: { jobs: JobStatus[]; permissions: string[] }) {
  const { shortDate } = useFormat();
  const router = useRouter();
  const [busy, setBusy] = React.useState<string | null>(null);
  const [note, setNote] = React.useState<{ key: string; text: string; ok: boolean; detail?: string[] } | null>(null);

  /**
   * Run a sweep by hand.
   *
   * Only offered for PLATFORM-scoped jobs. A school-scoped sweep pressed here
   * would run inside the PLATFORM's own org and report "0 found" — an answer
   * that looks like success and means nothing — so those say where their control
   * lives instead.
   */
  /**
   * WHO THIS CONSOLE'S BUTTON IS FOR. A CALLER job's catalogue permission is a
   * SCHOOL's (`privacy.archive.manage`, `notification.send`) — nobody on this
   * console holds it, so the row read "Needs privacy.archive.manage" and the
   * operator could never press their own console's button. Their door is
   * `platform.operate`, and pressing it runs the fleet.
   */
  const canPress = (job: JobStatus) =>
    job.manual
      ? hasPermission(permissions, job.manual.permission as Permission) ||
        (job.manual.scope === "CALLER" && hasPermission(permissions, "platform.operate"))
      : false;

  const runNow = async (job: JobStatus) => {
    if (!job.manual) return;
    setBusy(job.key);
    setNote(null);
    const res = await sendSms(job.manual.scope === "PLATFORM" ? "POST" : "POST", job.manual.path);
    setBusy(null);
    setNote({
      key: job.key,
      ok: res.ok,
      text: res.ok ? summarise(res.data) : (res.error ?? "It did not run."),
      detail: res.ok ? previewLines(res.data) : undefined,
    });
    // The row's own state is what the operator came here to read, so refresh it
    // rather than leaving a stale "Late" beside a run that just succeeded.
    if (res.ok) router.refresh();
  };
  const when = (iso: string | null) => {
    if (!iso) return "—";
    const d = new Date(iso);
    const mins = Math.round((Date.now() - d.getTime()) / 60000);
    if (mins < 60) return `${mins} min ago`;
    if (mins < 1440) return `${Math.round(mins / 60)} h ago`;
    return shortDate(iso);
  };

  // Problems first. An operator opening this page is asking "is anything
  // wrong?", and making them scan thirteen rows for it is the wrong answer.
  // A job firing far more often than declared is a fault too, and the one this
  // page could not see: it asks whether a job ran RECENTLY, so a sweep running
  // sixty times an hour was the healthiest-looking row here. That is how a stale
  // every-minute schedule hid for 874 firings.
  // A PARTIAL RUN IS NOT A HEALTHY RUN. A cross-tenant sweep that catches per
  // school does not throw, so lastOk stays true and every other signal is clean
  // — a run that skipped four schools looked exactly like one that swept the
  // whole fleet.
  // A BACKLOG IS A PROBLEM EVEN WHEN THE RUN WAS CLEAN. Measured on a
  // 3,500-school fleet: after a queue outage stranded 21,918 deliveries the
  // hourly recovery sweep returned scanned=500 requeued=500 failed=0 every hour
  // — every signal above green — while 21,858 families were still waiting.
  const wrong = (j: JobStatus) =>
    j.neverRun ||
    j.overdue ||
    j.lastOk === false ||
    j.overrunning ||
    (j.lastFailed ?? 0) > 0 ||
    (j.lastBacklog ?? 0) > 0;
  const sorted = [...jobs].sort((a, b) => Number(wrong(b)) - Number(wrong(a)));
  const problems = sorted.filter(wrong).length;

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        {problems === 0
          ? `All ${jobs.length} jobs have run recently and finished cleanly.`
          : `${problems} of ${jobs.length} job${problems === 1 ? "" : "s"} need${problems === 1 ? "s" : ""} attention.`}
      </p>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs uppercase text-muted-foreground">
              <th className="px-3 py-2 font-medium">Job</th>
              <th className="px-3 py-2 font-medium">Runs</th>
              <th className="px-3 py-2 font-medium">Last run</th>
              <th className="px-3 py-2 font-medium">State</th>
              <th className="px-3 py-2 font-medium">What it did</th>
              <th className="px-3 py-2 font-medium">Run</th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((j) => (
              <tr key={j.key} className="border-b border-border last:border-0">
                <td className="px-3 py-2">
                  <span className="font-medium">{j.label}</span>
                  <div className="text-xs text-muted-foreground">{j.key}</div>
                </td>
                <td className="px-3 py-2 text-muted-foreground">
                  {cadence(j.everyMinutes)}
                  {/* What it ACTUALLY did, beside what it should. A schedule
                      changed in the code does not move the old one in Redis, so
                      these two can disagree without anything looking broken. */}
                  <div className={j.overrunning ? "text-xs text-destructive" : "text-xs"}>
                    {j.runsInDay} run{j.runsInDay === 1 ? "" : "s"} in 24h
                    {j.overrunning ? ` — expected about ${j.expectedInDay}` : ""}
                  </div>
                </td>
                <td className="px-3 py-2 text-muted-foreground">
                  {when(j.lastStartedAt)}
                  {j.lastTrigger === "MANUAL" && (
                    // A run somebody triggered by hand is not evidence the timer
                    // works, which is the question this page answers.
                    <div className="text-xs">triggered by hand</div>
                  )}
                </td>
                <td className="px-3 py-2">
                  {j.neverRun ? (
                    <Badge variant="destructive">Never run</Badge>
                  ) : j.lastOk === false ? (
                    <Badge variant="destructive">Failed</Badge>
                  ) : j.overdue ? (
                    <Badge variant="destructive">Late</Badge>
                  ) : j.overrunning ? (
                    <Badge variant="destructive">Too often</Badge>
                  ) : (j.lastFailed ?? 0) > 0 ? (
                    <Badge variant="destructive">Partial</Badge>
                  ) : (j.lastBacklog ?? 0) > 0 ? (
                    // Not "Partial": the run did everything it was allowed to.
                    // The problem is what it was not allowed to reach.
                    <Badge variant="destructive">Behind</Badge>
                  ) : (
                    <Badge variant="secondary">OK</Badge>
                  )}
                </td>
                <td className="px-3 py-2 text-muted-foreground">
                  {j.overrunning ? (
                    <span className="text-destructive">
                      Firing far more often than its schedule says. Usually a second, older
                      repeatable left in Redis by a cron change — it is removed at the next restart.
                    </span>
                  ) : j.neverRun ? (
                    <span>
                      No record of this job ever running. Check the scheduler is registered and the
                      worker is up.
                    </span>
                  ) : (j.lastFailed ?? 0) > 0 ? (
                    <span className="text-destructive">
                      Ran, but {j.lastFailed} {j.lastFailed === 1 ? "item" : "items"} could not be
                      processed and {j.lastFailed === 1 ? "was" : "were"} left as they were. The log
                      names them.
                    </span>
                  ) : (j.lastBacklog ?? 0) > 0 ? (
                    <span className="text-destructive">
                      Ran cleanly, but {(j.lastBacklog ?? 0).toLocaleString()} more{" "}
                      {j.lastBacklog === 1 ? "item was" : "items were"} due and not reached — this run
                      filled its batch. It clears over the following runs; if the number is not
                      falling, work is arriving faster than the batch drains it.
                    </span>
                  ) : j.lastError ? (
                    <span className="text-destructive">{j.lastError.slice(0, 160)}</span>
                  ) : (
                    summarise(j.lastSummary)
                  )}
                  {note?.key === j.key && (
                    <div className={note.ok ? "mt-1 text-xs text-primary" : "mt-1 text-xs text-destructive"}>
                      {note.ok ? `Ran just now — ${note.text}` : note.text}
                      {note.detail && note.detail.length > 0 && (
                        <ul className="mt-1 space-y-0.5 font-mono text-[11px] text-muted-foreground">
                          {note.detail.map((d) => (
                            <li key={d}>{d}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </td>
                <td className="px-3 py-2">
                  {!j.manual ? (
                    // Timer-only, and the reason belongs on the screen: rolling a
                    // partition forward outside its window creates an empty one.
                    <span className="text-xs text-muted-foreground">On a timer only</span>
                  ) : j.manual.scope === "SCHOOL" ? (
                    <span className="text-xs text-muted-foreground">
                      Per school{j.manual.where ? ` — ${j.manual.where}` : ""}
                    </span>
                  ) : !canPress(j) ? (
                    <span className="text-xs text-muted-foreground">
                      Needs {j.manual.scope === "CALLER" ? "platform.operate" : j.manual.permission}
                    </span>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy !== null}
                      onClick={() => runNow(j)}
                    >
                      {busy === j.key ? "Running…" : "Run now"}
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
