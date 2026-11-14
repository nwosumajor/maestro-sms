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
  exam?: { durationMinutes: number | null; deadline: string | null } | null;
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
  React.useEffect(() => {
    if (!deadline) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [deadline]);
  const start = async () => {
    setStarting(true);
    setStartError(null);
    const res = await fetch(endpoint(integrity, "start"), { method: "POST", credentials: "include" }).catch(() => null);
    setStarting(false);
    if (!res) return setStartError("Could not reach the school's server. Check your connection and try again.");
    if (!res.ok) return setStartError(await readApiError(res));
    setDeadline(((await res.json()) as { deadline: string }).deadline);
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
        setSave(res.ok ? "saved" : "error");
      } catch {
        setSave("error");
      }
    },
    [integrity],
  );

  // Debounced autosave on edits.
  const onChange = (next: string) => {
    setContent(next);
    setSave("saving");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void autosave(next), 1200);
  };

  React.useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);

  const onSubmit = async () => {
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await fetch(endpoint(integrity, "submit"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ content }),
      });
      // A REFUSAL IS SAID. This ignored every non-2xx, so an empty answer or a
      // closed exam looked like a button that did nothing.
      if (res.ok) setSubmitted(true);
      else setSubmitError(await readApiError(res));
    } catch {
      setSubmitError("Could not reach the school's server. Your work is saved here — try again.");
    } finally {
      setSubmitting(false);
    }
  };

  const saveLabel =
    save === "saving" ? "Saving…"
    : save === "saved" ? "Saved just now"
    : save === "error" ? "Couldn't save — keep writing, we'll retry"
    : "";

  if (submitted) {
    return (
      <div className="rounded-lg border border-border bg-card p-8 text-center">
        <h1 className="text-xl font-semibold">Submitted</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Your answer for “{assessmentTitle}” has been submitted. You can close this tab.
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
  const msLeft = deadline && now !== null ? new Date(deadline).getTime() - now : null;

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

      {/* THE CLOCK REACHING ZERO SAID NOTHING. Nothing is submitted for the
          pupil, so they are told BEFORE it ends and when it has. Submit is
          deliberately NOT disabled at zero: this countdown runs on the device's
          clock and the school's server is the one that decides, so a device
          running fast must not lock out a pupil who still has time. */}
      {msLeft !== null && msLeft > 0 && msLeft < 60_000 && (
        <p role="status" className="text-right text-sm text-destructive">
          Less than a minute left. Press Submit now — your answer is not handed in for you when the time ends.
        </p>
      )}
      {msLeft !== null && msLeft <= 0 && (
        <p role="status" className="text-right text-sm text-destructive">
          This device&rsquo;s clock says your time is up. Press Submit straight away — the school&rsquo;s server decides
          whether it is still accepted.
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
