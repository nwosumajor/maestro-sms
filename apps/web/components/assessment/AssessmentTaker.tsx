"use client";

// =============================================================================
// AssessmentTaker — student test-taking surface (Screen 1)
// =============================================================================
// Composes the integrity-aware answer field with a focused header (title, time,
// save status) and the submit/save actions. Autosaves drafts (append-only on the
// server) and submits. The monitoring banner + paste friction live inside
// AssessmentAnswerField and only appear when monitoring is active (and never for
// an exempt student) — so this screen is identical for an exempt student minus
// the banner. NOTHING here can block submission (no enforcement).
// =============================================================================

import * as React from "react";
import { ClockIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AssessmentAnswerField } from "@/components/assessment/AssessmentAnswerField";
import { SubmissionFileUpload } from "@/components/assessment/SubmissionFileUpload";
import type { IntegrityClientConfig } from "@/lib/integrity/hooks";
import { readApiError } from "@/lib/api-error";

type SaveState = "idle" | "saving" | "saved" | "error";

export interface AssessmentTakerProps {
  assessmentTitle: string;
  timeRemainingLabel: string;
  initialContent: string;
  integrity: IntegrityClientConfig; // carries apiBaseUrl + ids + toggles + consent + exempt
  /** Teacher-enabled file answer + the student's current file state. */
  fileUpload?: { enabled: boolean; fileName: string | null; uploaded: boolean };
  alreadySubmitted?: boolean;
  /** A TIMED exam: must be STARTED before it can be submitted, and the server
   *  holds the deadline. Null/absent for an ordinary assessment. */
  exam?: { durationMinutes: number | null; deadline: string | null; serverNow?: string } | null;
  /** The server already handed this in when the time ran out. */
  closedAtDeadline?: boolean;
  /** Optional contextual back link (e.g. to the class), from the Stitch V3 polish. */
  backHref?: string;
  backLabel?: string;
}

const wordCount = (s: string) => {
  const t = s.trim();
  return t ? t.split(/\s+/).length : 0;
};

const endpoint = (cfg: IntegrityClientConfig, action: "autosave" | "submit" | "start") =>
  `${cfg.apiBaseUrl.replace(/\/$/, "")}/assessments/${cfg.assessmentId}/submissions/${cfg.submissionId}/${action}`;

/** "12:05" from milliseconds; the server re-checks the deadline on submit. */
const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};

export function AssessmentTaker({
  assessmentTitle,
  timeRemainingLabel,
  initialContent,
  integrity,
  fileUpload,
  alreadySubmitted,
  exam,
  closedAtDeadline,
  backHref,
  backLabel,
}: AssessmentTakerProps) {
  const [content, setContent] = React.useState(initialContent);
  const [save, setSave] = React.useState<SaveState>("idle");
  const [submitting, setSubmitting] = React.useState(false);
  const [submitted, setSubmitted] = React.useState(Boolean(alreadySubmitted));
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const [submitError, setSubmitError] = React.useState<string | null>(null);
  // A TIMED EXAM HAD NO START. The server refuses to submit one that was never
  // started, and nothing on any screen started it — so a pupil wrote their
  // answer, pressed Submit, and nothing happened: the refusal was discarded.
  const [deadline, setDeadline] = React.useState<string | null>(exam?.deadline ?? null);
  const [starting, setStarting] = React.useState(false);
  const [startError, setStartError] = React.useState<string | null>(null);
  const [now, setNow] = React.useState<number | null>(null);
  // THE SERVER'S CLOCK, NOT THE DEVICE'S. The countdown now ACTS at zero, so a
  // device running five minutes fast would hand a pupil's paper in five minutes
  // early. The server says what time it is with the page and with Start; the
  // difference is applied to every tick. Measured late rather than early (the
  // response took time to arrive), which errs toward showing slightly MORE time
  // — the safe side, and the server's grace covers it.
  const offset = React.useRef(0);
  const syncClock = (serverNow: string | undefined) => {
    const t = serverNow ? new Date(serverNow).getTime() : NaN;
    if (!Number.isNaN(t)) offset.current = t - Date.now();
  };
  const synced = React.useRef(false);
  if (!synced.current) {
    synced.current = true;
    syncClock(exam?.serverNow);
  }
  // Time ran out and the server handed in what was saved.
  const [timedOut, setTimedOut] = React.useState(Boolean(closedAtDeadline));
  React.useEffect(() => {
    // The clock stops once the paper is handed in: it was still ticking, and
    // re-drawing the page every second, behind the "Submitted" notice.
    if (!deadline || submitted) return;
    setNow(Date.now() + offset.current);
    const id = setInterval(() => setNow(Date.now() + offset.current), 1000);
    return () => clearInterval(id);
  }, [deadline, submitted]);
  const start = async () => {
    setStarting(true);
    setStartError(null);
    const res = await fetch(endpoint(integrity, "start"), { method: "POST", credentials: "include" }).catch(() => null);
    setStarting(false);
    if (!res) return setStartError("Could not reach the school's server. Check your connection and try again.");
    if (!res.ok) return setStartError(await readApiError(res));
    const started = (await res.json()) as { deadline: string; serverNow?: string };
    syncClock(started.serverNow);
    setDeadline(started.deadline);
  };

  const autosave = React.useCallback(
    async (value: string) => {
      setSave("saving");
      try {
        const res = await fetch(endpoint(integrity, "autosave"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ content: value }),
        });
        // 409: the paper is closed — handed in already, or the time ran out and
        // the server handed in what was saved. Not a save to retry.
        if (res.status === 409) {
          setTimedOut(Boolean(deadline));
          setSubmitted(true);
          return;
        }
        setSave(res.ok ? "saved" : "error");
      } catch {
        setSave("error");
      }
    },
    [integrity, deadline],
  );

  // Debounced autosave on edits.
  const onChange = (next: string) => {
    setContent(next);
    setSave("saving");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void autosave(next), 1200);
  };

  React.useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);

  const onSubmit = async (atTimeUp = false) => {
    setSubmitting(true);
    setSubmitError(null);
    if (timer.current) clearTimeout(timer.current); // a pending save must not land after the hand-in
    try {
      const res = await fetch(endpoint(integrity, "submit"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ content }),
      });
      // A REFUSAL IS SAID. This ignored every non-2xx, so an empty answer or a
      // closed exam looked like a button that did nothing.
      if (res.ok) {
        setTimedOut(atTimeUp);
        setSubmitted(true);
      } else if (res.status === 409 || atTimeUp) {
        // Closed by the server — or about to be: at time-up a refusal (an empty
        // answer, say) changes nothing, the server hands in what was saved.
        setTimedOut(Boolean(deadline));
        setSubmitted(true);
      } else setSubmitError(await readApiError(res));
    } catch {
      // At time-up there is nothing to retry: the server hands in the saved work
      // itself, whether or not this device can reach it.
      if (atTimeUp) {
        setTimedOut(true);
        setSubmitted(true);
      } else setSubmitError("Could not reach the school's server. Your work is saved here — try again.");
    } finally {
      setSubmitting(false);
    }
  };

  const saveLabel =
    save === "saving" ? "Saving…"
    : save === "saved" ? "Saved just now"
    : save === "error" ? "Couldn't save — keep writing, we'll retry"
    : "";

  // AT ZERO THE PAPER IS HANDED IN. The server does this whatever happens here
  // — it closes the paper from what was saved, at the next request anybody makes
  // — so this is a courtesy, not the mechanism: it lands inside the server's
  // grace and so carries the last words typed, which an autosave may not have.
  // Once only; a refusal (an empty answer) is shown and the server still closes.
  const msLeft = deadline && now !== null ? new Date(deadline).getTime() - now : null;
  const autoSubmitted = React.useRef(false);
  React.useEffect(() => {
    if (msLeft === null || msLeft > 0 || submitted || autoSubmitted.current) return;
    autoSubmitted.current = true;
    void onSubmit(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fires once when the clock crosses zero
  }, [msLeft, submitted]);

  if (submitted) {
    return (
      <div className="rounded-lg border border-border bg-card p-8 text-center">
        <h1 className="text-xl font-semibold">{timedOut ? "Time is up" : "Submitted"}</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          {timedOut
            ? `Your time for “${assessmentTitle}” ran out, and the work you had saved was handed in as it stood. You can close this tab.`
            : `Your answer for “${assessmentTitle}” has been submitted. You can close this tab.`}
        </p>
      </div>
    );
  }

  // Not started yet: nothing to write in until the clock runs.
  if (exam && !deadline) {
    return (
      <div className="rounded-lg border border-border bg-card p-8 text-center">
        <h1 className="text-xl font-semibold">{assessmentTitle}</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          This is a timed exam{exam.durationMinutes ? ` of ${exam.durationMinutes} minutes` : ""}. Your time starts when
          you press Start, and it keeps running if you leave this page.
        </p>
        <Button className="mt-4" disabled={starting} onClick={() => void start()}>
          {starting ? "Starting…" : "Start exam"}
        </Button>
        {startError && <p className="mt-3 text-sm text-destructive">{startError}</p>}
      </div>
    );
  }
  return (
    <div className="space-y-5">
      {/* Contextual back link (Stitch V3 polish). */}
      {backHref && (
        <a
          href={backHref}
          className="inline-block text-sm text-muted-foreground hover:text-foreground"
        >
          ← {backLabel ?? "Back"}
        </a>
      )}

      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{assessmentTitle}</h1>
          <p className="mt-0.5 text-sm text-muted-foreground" aria-live="polite">
            {saveLabel || "Your work autosaves as you write."}
          </p>
        </div>
        {/* Outline time-remaining pill (calmer than a filled badge). */}
        <div className="flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-sm tabular-nums">
          <ClockIcon className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
          <span className="text-muted-foreground">Time remaining</span>
          <span className={`font-medium tabular-nums ${msLeft !== null && msLeft < 60_000 ? "text-destructive" : ""}`}>
            {deadline ? (msLeft === null ? "…" : clock(msLeft)) : timeRemainingLabel}
          </span>
        </div>
      </div>

      <AssessmentAnswerField
        fieldId="answer"
        value={content}
        onValueChange={onChange}
        integrity={integrity}
        placeholder="Write your answer here…"
        disabled={submitting}
      />

      {/* Live word count (Stitch V3 polish) — plain textarea, so this is derived
          from value, not an editor toolbar. */}
      <div className="-mt-2 text-right text-xs text-muted-foreground tabular-nums">
        Word count: {wordCount(content)}
      </div>

      {/* Teacher-enabled file answer (upload a worked solution). */}
      {fileUpload?.enabled && (
        <SubmissionFileUpload
          apiBaseUrl={integrity.apiBaseUrl}
          assessmentId={integrity.assessmentId}
          submissionId={integrity.submissionId}
          initialFileName={fileUpload.fileName}
          initialUploaded={fileUpload.uploaded}
          disabled={submitting || submitted}
        />
      )}

      {/* THE CLOCK REACHING ZERO SAID NOTHING. The pupil is told before it
          ends what will happen when it does. */}
      {msLeft !== null && msLeft > 0 && msLeft < 60_000 && (
        <p role="status" className="text-right text-sm text-destructive">
          Less than a minute left. When the time ends, what you have written is handed in as it stands.
        </p>
      )}
      {msLeft !== null && msLeft <= 0 && (
        <p role="status" className="text-right text-sm text-destructive">
          Time is up — handing in what you have written…
        </p>
      )}
      {submitError && (
        <p role="alert" className="text-right text-sm text-destructive">
          {submitError}
        </p>
      )}
      <div className="flex items-center justify-end gap-3">
        <Button
          variant="outline"
          onClick={() => void autosave(content)}
          disabled={submitting}
        >
          Save draft
        </Button>
        <Button onClick={() => void onSubmit()} disabled={submitting}>
          {submitting ? "Submitting…" : "Submit"}
        </Button>
      </div>
    </div>
  );
}
