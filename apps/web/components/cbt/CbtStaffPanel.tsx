"use client";

// Staff CBT console. Question banks are authored per-question (Kahoot-style
// form: prompt + option fields + a radio marking the correct choice), with a
// bulk-paste mode for spreadsheet imports. A teacher is scoped to the subjects
// and classes they teach (the server enforces it; the pickers only offer them).
// Publishing an exam and releasing its answer key are both maker-checker: the
// author requests, a different reviewer (publish) / the principal (answers)
// approves via the Approvals inbox. The server holds every answer key; this
// panel never sees one for an open sitting.

import { useChoice } from "@/lib/use-choice";
import type { CbtAuthoringOptionsDto, CbtAvailabilityDto, CbtBankDto, CbtExamDto, CbtExamResultsDto, CbtIntegritySummaryDto, Serialized } from "@sms/types";
import { useFormat } from "@/components/shell/RegionProvider";
import * as React from "react";
import { useRouter } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { AutoTextarea } from "@/components/ui/auto-textarea";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { readApiError } from "@/lib/api-error";
import { CbtMarkingConsole } from "@/components/cbt/CbtMarkingConsole";
import { CbtBankEditor } from "@/components/cbt/CbtBankEditor";


import { NumberInput } from "@/components/ui/number-input";
type Bank = Serialized<CbtBankDto>;
type Exam = Serialized<CbtExamDto>;
type Options = Serialized<CbtAuthoringOptionsDto>;

async function post(path: string, body?: unknown, method = "POST") {
  return fetch(`/api/sms/${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
}

// `level` targets a curriculum level (Class.level) so ONE subject bank serves
// SS1A/SS2A/SS3A; blank means "any level". `topic` feeds exam blueprints.
type DraftQuestion = {
  prompt: string;
  choices: string[];
  answerIndex: number;
  level: string;
  topic: string;
  /** OBJECTIVE (pick a choice) or THEORY (written answer, marked by hand). */
  type: "OBJECTIVE" | "THEORY";
  /** THEORY only. */
  maxMarks: string;
  markGuide: string;
};
const emptyQuestion = (): DraftQuestion => ({ prompt: "", choices: ["", "", "", ""], answerIndex: 0, level: "", topic: "", type: "OBJECTIVE", maxMarks: "5", markGuide: "" });

/** One question per line: prompt | choice1 | choice2 | ... | #correctIndex */
function parseBulk(text: string): DraftQuestion[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split("|").map((p) => p.trim());
      const last = parts[parts.length - 1] ?? "";
      const answerIndex = Number(last.replace(/^#/, ""));
      return { prompt: parts[0] ?? "", choices: parts.slice(1, -1), answerIndex, level: "", topic: "", type: "OBJECTIVE" as const, maxMarks: "5", markGuide: "" };
    });
}

/** Drop blank options and re-point answerIndex at the kept correct one.
 *  Returns an error string instead when the question doesn't hold together. */
function compactQuestion(q: DraftQuestion, n: number): DraftQuestion | string {
  const prompt = q.prompt.trim();
  if (!prompt) return `Question ${n} needs a prompt.`;
  // A THEORY question has no options to validate — just a prompt and a ceiling.
  if (q.type === "THEORY") {
    const max = Number(q.maxMarks);
    if (!Number.isInteger(max) || max < 1 || max > 100) return `Question ${n}: marks must be a whole number from 1 to 100.`;
    return { ...q, prompt, choices: [], answerIndex: 0 };
  }
  const kept: string[] = [];
  let answerIndex = -1;
  q.choices.forEach((c, i) => {
    const v = c.trim();
    if (!v) return;
    if (i === q.answerIndex) answerIndex = kept.length;
    kept.push(v);
  });
  if (kept.length < 2) return `Question ${n} needs at least two options.`;
  if (answerIndex < 0) return `Question ${n}: mark one of the filled options as correct.`;
  return { ...q, prompt, choices: kept, answerIndex };
}

export function CbtStaffPanel({
  banks,
  exams,
  examTotal,
  examPage,
  examPageSize,
  examQuery,
  options,
  canManage = false,
}: {
  banks: Bank[];
  exams: Exam[];
  /** Counted in SQL over the whole console, never narrowed by the page. */
  examTotal: number;
  examPage: number;
  examPageSize: number;
  examQuery: string;
  options: Options;
  /** cbt.manage — an EDITOR. A cbt.review head teacher sees this panel too but
   *  must never be offered the answer key; the server refuses them anyway, and
   *  a button that always 404s is a worse experience than no button. */
  canManage?: boolean;
}) {
  // Dates follow the SCHOOL's timezone, not the platform's.
  const { dateTime } = useFormat();
  // Levels the caller can actually target, derived from their own classes — so a
  // teacher tags questions with the levels they teach, not a free-typed number.
  const levelOptions = React.useMemo(() => {
    const seen = new Map<number, string>();
    for (const c of options.classes) {
      if (c.level == null) continue;
      if (!seen.has(c.level)) seen.set(c.level, `Level ${c.level}`);
    }
    return [...seen.entries()].sort((a, b) => a[0] - b[0]).map(([level, label]) => ({ level, label }));
  }, [options.classes]);

  const [msg, setMsg] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  // Bank create, and correcting one already made
  const [bankName, setBankName] = React.useState("");
  const [renaming, setRenaming] = React.useState<string | null>(null);
  const [renameTo, setRenameTo] = React.useState("");
  const [moveTo, setMoveTo] = React.useState("");
  const [bankSubjectId, setBankSubjectId] = useChoice(options.subjects.map((x) => x.id));

  // Question authoring
  const [qBank, setQBank] = useChoice(banks.map((x) => x.id));
  const [qMode, setQMode] = React.useState<"form" | "bulk">("form");
  const [questions, setQuestions] = React.useState<DraftQuestion[]>([emptyQuestion()]);
  const [qText, setQText] = React.useState("");

  // Exam create
  const [exam, setExam] = React.useState({
    title: "",
    bankId: banks[0]?.id ?? "",
    classId: "",
    objectiveCount: "20",
    theoryCount: "0",
    durationMinutes: "40",
    startAt: "",
    endAt: "",
  });
  const [results, setResults] = React.useState<Serialized<CbtExamResultsDto> | null>(null);
  // What the exam room recorded while pupils sat it — collected and alerted on
  // for as long as it existed, with nowhere for a teacher to READ it.
  const [signals, setSignals] = React.useState<{ title: string; rows: Serialized<CbtIntegritySummaryDto>[] } | null>(null);
  const [marking, setMarking] = React.useState<{ id: string; title: string } | null>(null);

  const setQ = (i: number, patch: Partial<DraftQuestion>) =>
    setQuestions((qs) => qs.map((q, j) => (j === i ? { ...q, ...patch } : q)));
  const setChoice = (i: number, k: number, v: string) =>
    setQuestions((qs) => qs.map((q, j) => (j === i ? { ...q, choices: q.choices.map((x, m) => (m === k ? v : x)) } : q)));

  // A soft refresh for the question editor: it reloads its own list, and this
  // updates the bank's question count without the full page reload `act` does.
  const router = useRouter();

  // A SOFT refresh. This used to `window.location.reload()`, which threw the
  // success message away the instant it was set — the teacher pressed "Submit
  // for approval" and saw the page blink, with nothing saying it had worked.
  // The lists are server props, so `router.refresh()` re-reads them and keeps
  // this component's state, the message included.
  // HOW MANY QUESTIONS THIS PAPER CAN DRAW, before asking for more than exist.
  const [available, setAvailable] = React.useState<Serialized<CbtAvailabilityDto> | null>(null);
  const [availableFailed, setAvailableFailed] = React.useState(false);
  React.useEffect(() => {
    setAvailable(null);
    setAvailableFailed(false);
    if (!exam.bankId) return;
    let live = true;
    void (async () => {
      const q = exam.classId ? `?classId=${encodeURIComponent(exam.classId)}` : "";
      const res = await fetch(`/api/sms/cbt/banks/${exam.bankId}/availability${q}`).catch(() => null);
      if (!live) return;
      if (res?.ok) setAvailable((await res.json()) as Serialized<CbtAvailabilityDto>);
      // An absent hint reads as "nothing to say"; a failed read is not that.
      else setAvailableFailed(true);
    })();
    return () => {
      live = false;
    };
  }, [exam.bankId, exam.classId]);

  const act = async (fn: () => Promise<Response>, okMsg: string, reload = true) => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fn();
      if (res.ok) {
        setMsg(okMsg);
        if (reload) router.refresh();
        return res;
      }
      setMsg(await readApiError(res));
      return null;
    } catch {
      setMsg("The request did not reach the server — check your connection and try again.");
      return null;
    } finally {
      setBusy(false);
    }
  };

  /**
   * Push Section A + B to the gradesheet and SAY WHAT HAPPENED.
   *
   * The server returns how many candidates were recorded and, for those it
   * skipped, why: grades away at head-teacher/principal review, a candidate no
   * longer in the class, or a script with no marks. Those are not
   * interchangeable — the first is something the teacher can act on, and it can
   * account for an entire class.
   */
  const recordGrades = async (examId: string) => {
    setBusy(true);
    setMsg(null);
    // A network failure must not leave every button on the panel disabled.
    const res = await post(`cbt/exams/${examId}/record-grades`).catch(() => null);
    setBusy(false);
    if (!res) {
      setMsg("The request did not reach the server — check your connection and try again.");
      return;
    }
    if (!res.ok) {
      setMsg(await readApiError(res));
      return;
    }
    const r = (await res.json().catch(() => null)) as {
      recorded?: number;
      skipped?: number;
      revertedFromPublished?: number;
      reasons?: { awaitingApproval?: number; notInClass?: number; unmarked?: number; failed?: number };
      termName?: string;
    } | null;
    const recorded = r?.recorded ?? 0;
    const skipped = r?.skipped ?? 0;
    const why: string[] = [];
    if (r?.reasons?.awaitingApproval) why.push(`${r.reasons.awaitingApproval} awaiting head-teacher/principal approval`);
    if (r?.reasons?.notInClass) why.push(`${r.reasons.notInClass} no longer in the class or not offering the subject`);
    if (r?.reasons?.unmarked) why.push(`${r.reasons.unmarked} with no marks to record`);
    if (r?.reasons?.failed) why.push(`${r.reasons.failed} failed`);
    const tail = why.length ? ` Skipped ${skipped}: ${why.join("; ")}.` : "";
    // Name the TERM. A paper with no term of its own writes to the school's
    // current term, and a teacher pressing this for last term's paper has no
    // other way to see which gradesheet they just filled.
    const where = r?.termName ? ` (${r.termName})` : "";
    // Recording over an ALREADY-PUBLISHED result sends it back to draft, which
    // takes that subject off every live report card until the head teacher and
    // principal pass it again. Correct, and the part a parent notices — so it is
    // said out loud rather than left for someone to discover.
    const reverted = r?.revertedFromPublished ?? 0;
    const back = reverted
      ? ` ${reverted} previously published result${reverted === 1 ? " is" : "s are"} now back in draft and off report cards until re-approved.`
      : "";
    setMsg(
      recorded === 0
        ? `Nothing was recorded${where}.${tail || ` Skipped ${skipped}.`}`
        : `Recorded ${recorded} to the gradesheet${where}.${tail}${back}`,
    );
  };

  const saveQuestions = () => {
    let payload: DraftQuestion[];
    if (qMode === "form") {
      payload = [];
      for (let i = 0; i < questions.length; i++) {
        const out = compactQuestion(questions[i]!, i + 1);
        if (typeof out === "string") return setMsg(out);
        payload.push(out);
      }
    } else {
      payload = parseBulk(qText);
      const bad = payload.find(
        (q) => !q.prompt || q.choices.length < 2 || !Number.isInteger(q.answerIndex) || q.answerIndex < 0 || q.answerIndex >= q.choices.length,
      );
      if (bad) return setMsg(`Check this line — it doesn't parse: "${bad.prompt || "(empty)"}"`);
      if (payload.length === 0) return setMsg("Nothing to add yet.");
    }
    // Wire shape: level is a number or null ("any level"), topic a trimmed
    // string or null. The server re-validates both.
    const wire = payload.map((q) => ({
      prompt: q.prompt,
      choices: q.choices,
      answerIndex: q.answerIndex,
      level: q.level.trim() ? Number(q.level) : null,
      topic: q.topic.trim() || null,
      type: q.type,
      // Theory-only fields; the server ignores them for objective questions.
      maxMarks: q.type === "THEORY" ? Number(q.maxMarks) : null,
      markGuide: q.type === "THEORY" ? q.markGuide.trim() || null : null,
    }));
    void act(() => post(`cbt/banks/${qBank}/questions`, { questions: wire }), `${wire.length} question${wire.length === 1 ? "" : "s"} added.`);
  };

  // A teacher may only aim an exam at a class where they teach the bank's subject.
  const examBank = banks.find((b) => b.id === exam.bankId);
  const examClasses = options.schoolWide
    ? options.classes
    : options.classes.filter((c) => !examBank?.subjectId || (c.subjectIds ?? []).includes(examBank.subjectId));

  return (
    <div className="space-y-6">
      {/* Marking console — opened from an exam row; theory only. */}
      {marking && (
        <div className="space-y-2">
          <button type="button" onClick={() => setMarking(null)} className="text-sm text-primary underline">
            ← Back to the CBT console
          </button>
          <CbtMarkingConsole examId={marking.id} examTitle={marking.title} />
        </div>
      )}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Question banks</CardTitle>
          <CardDescription>
            {options.schoolWide
              ? "Reusable pools of multiple-choice questions, organised by subject."
              : "Reusable pools of multiple-choice questions for the subjects you teach."}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {banks.length > 0 && (
            <ul className="space-y-1.5">
              {banks.map((b) => (
                <li key={b.id} className="rounded-md border border-border px-3 py-2 text-sm">
                  <div className="flex items-center justify-between">
                    <span>
                      <span className="font-medium">{b.name}</span>
                      {b.subject && <span className="text-muted-foreground"> · {b.subject}</span>}
                    </span>
                    <div className="flex items-center gap-2">
                      <Badge variant="secondary">{b.questionCount} questions</Badge>
                      <button
                        type="button"
                        onClick={() => setRenaming(renaming === b.id ? null : b.id)}
                        aria-expanded={renaming === b.id}
                        className="rounded-md border border-input px-2 py-0.5 text-xs font-medium hover:bg-muted"
                      >
                        Rename / move
                      </button>
                    </div>
                  </div>
                  {renaming === b.id && (
                    <div className="mt-2 space-y-2 rounded-md border border-dashed border-border p-2">
                      <div className="flex flex-wrap items-end gap-2">
                        <Input
                          className="w-56"
                          aria-label={`New name for ${b.name}`}
                          placeholder={b.name}
                          value={renameTo}
                          onChange={(e) => setRenameTo(e.target.value)}
                        />
                        <select
                          aria-label={`Subject for ${b.name}`}
                          value={moveTo}
                          onChange={(e) => setMoveTo(e.target.value)}
                          className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                        >
                          <option value="">Leave the subject as it is</option>
                          {options.subjects.map((s) => (
                            <option key={s.id} value={s.id}>{s.name}</option>
                          ))}
                        </select>
                        <Button
                          size="sm"
                          disabled={busy || (!renameTo.trim() && !moveTo)}
                          onClick={() =>
                            act(
                              () =>
                                post(`cbt/banks/${b.id}`, {
                                  ...(renameTo.trim() ? { name: renameTo.trim() } : {}),
                                  ...(moveTo ? { subjectId: moveTo } : {}),
                                }, "PUT"),
                              "Bank updated.",
                            ).then(() => { setRenaming(null); setRenameTo(""); setMoveTo(""); })
                          }
                        >
                          Save
                        </Button>
                      </div>
                      {/* THE SUBJECT IS NOT A LABEL. It decides which teachers can
                          reach the bank, and which column of a report card the
                          marks from its papers land in — so a reader has to know
                          what moving it does, and what it leaves alone. */}
                      <p className="text-xs text-muted-foreground">
                        The subject decides who can edit this bank and which subject its exams are
                        marked under. Its questions move with it. Marks already recorded are not
                        changed — correcting the bank fixes where the next exam lands.
                      </p>
                    </div>
                  )}
                  {/* Read the bank back, correct a question, remove one. */}
                  <CbtBankEditor bankId={b.id} bankName={b.name} onChanged={() => router.refresh()} />
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap items-end gap-2">
            <Input className="w-56" placeholder="New bank name" value={bankName} onChange={(e) => setBankName(e.target.value)} />
            <select aria-label="Subject"
              value={bankSubjectId}
              onChange={(e) => setBankSubjectId(e.target.value)}
              className="h-9 rounded-md border border-input bg-background px-3 text-sm"
            >
              {options.schoolWide && <option value="">(no subject)</option>}
              {options.subjects.map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </select>
            <Button
              size="sm"
              disabled={busy || !bankName.trim() || (!options.schoolWide && !bankSubjectId)}
              onClick={() => act(() => post("cbt/banks", { name: bankName, subjectId: bankSubjectId || null }), "Bank created.")}
            >
              Create bank
            </Button>
          </div>
          {!options.schoolWide && options.subjects.length === 0 && (
            <p className="text-sm text-muted-foreground">
              You aren&apos;t assigned to any class subject yet — ask your school admin to assign you before creating a bank.
            </p>
          )}

          {banks.length > 0 && (
            <div className="space-y-3 border-t border-border pt-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">Add questions to</span>
                <select aria-label="Question bank" value={qBank} onChange={(e) => setQBank(e.target.value)} className="h-9 rounded-md border border-input bg-background px-3 text-sm">
                  {banks.map((b) => (
                    <option key={b.id} value={b.id}>{b.name}</option>
                  ))}
                </select>
                <span className="ml-auto flex rounded-md border border-border p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setQMode("form")}
                    className={`rounded px-2 py-1 ${qMode === "form" ? "bg-muted font-medium" : "text-muted-foreground"}`}
                  >
                    Question form
                  </button>
                  <button
                    type="button"
                    onClick={() => setQMode("bulk")}
                    className={`rounded px-2 py-1 ${qMode === "bulk" ? "bg-muted font-medium" : "text-muted-foreground"}`}
                  >
                    Bulk paste
                  </button>
                </span>
              </div>

              {qMode === "form" ? (
                <div className="space-y-4">
                  {questions.map((q, i) => (
                    <div key={i} className="space-y-2 rounded-lg border border-border p-3">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-muted-foreground">Question {i + 1}</span>
                        {questions.length > 1 && (
                          <button
                            type="button"
                            onClick={() => setQuestions((qs) => qs.filter((_, j) => j !== i))}
                            className="text-xs text-muted-foreground hover:text-destructive"
                          >
                            Remove
                          </button>
                        )}
                      </div>
                      <AutoTextarea
                        value={q.prompt}
                        onChange={(e) => setQ(i, { prompt: e.target.value })}
                        placeholder="Type the question…"
                        aria-label={`Question ${i + 1}`}
                      />
                      {/* Objective vs theory. Theory has no options — it is written
                          out and marked by a person, so it carries a mark ceiling
                          and a mark scheme instead of a correct choice. */}
                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          aria-label={`Question ${i + 1} type`}
                          className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                          value={q.type}
                          onChange={(e) => setQ(i, { type: e.target.value as "OBJECTIVE" | "THEORY" })}
                        >
                          <option value="OBJECTIVE">Objective (auto-marked)</option>
                          <option value="THEORY">Theory (marked by hand)</option>
                        </select>
                        {q.type === "THEORY" && (
                          <>
                            <label className="flex items-center gap-1 text-xs text-muted-foreground">
                              Marks
                              <NumberInput
                                aria-label={`Marks for question ${i + 1}`}
                                className="h-8 w-16 text-xs"
                                value={q.maxMarks}
                                onChange={(e) => setQ(i, { maxMarks: e.target.value })}
                              />
                            </label>
                            <AutoTextarea
                              aria-label={`Mark scheme for question ${i + 1}`}
                              className="flex-1 text-xs"
                              value={q.markGuide}
                              onChange={(e) => setQ(i, { markGuide: e.target.value })}
                              placeholder="Mark scheme — seen only by the marker"
                            />
                          </>
                        )}
                      </div>
                      {/* Level + topic: this is what lets ONE subject bank serve
                          SS1A/SS2A/SS3A. Blank level = usable by any class. */}
                      <div className="flex flex-wrap gap-2">
                        <select
                          aria-label={`Level for question ${i + 1}`}
                          className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                          value={q.level}
                          onChange={(e) => setQ(i, { level: e.target.value })}
                        >
                          <option value="">Any level</option>
                          {levelOptions.map((l) => <option key={l.level} value={String(l.level)}>{l.label}</option>)}
                        </select>
                        <Input
                          aria-label={`Topic for question ${i + 1}`}
                          className="h-8 w-40 text-xs"
                          value={q.topic}
                          onChange={(e) => setQ(i, { topic: e.target.value })}
                          placeholder="Topic (optional)"
                        />
                      </div>
                      {q.type === "OBJECTIVE" && (
                        <>
                      {/* ONE OPTION PER ROW, FULL WIDTH.
                          Two columns gave each option half the panel, which is
                          fine for "3 / 4 / 5" and far too narrow for a sentence
                          — a teacher could not read back what they had typed,
                          and the option too long for the box is exactly the one
                          a candidate needs to read in full.
                          SIBLING ASYMMETRY INSIDE ONE MODULE: `CbtBankEditor`,
                          which CORRECTS an existing question, has always used
                          full-width rows; this form, which WRITES them, did
                          not. Same layout now, so the two cannot show a teacher
                          different things about one question. */}
                      <div className="space-y-1.5">
                        {q.choices.map((c, k) => (
                          <label key={k} className="flex items-start gap-2">
                            <input
                              type="radio"
                              name={`cbt-correct-${i}`}
                              checked={q.answerIndex === k}
                              onChange={() => setQ(i, { answerIndex: k })}
                              className="mt-2.5"
                              title="Mark correct"
                              aria-label={`Option ${"ABCDEF"[k]} of question ${i + 1} is the correct answer`}
                            />
                            <span className="mt-2 w-4 text-xs font-semibold text-muted-foreground">{"ABCDEF"[k]}</span>
                            <AutoTextarea
                              className="flex-1"
                              aria-label={`Option ${"ABCDEF"[k]} of question ${i + 1}`}
                              value={c}
                              onChange={(e) => setChoice(i, k, e.target.value)}
                              placeholder={`Option ${"ABCDEF"[k]}${k < 2 ? " (required)" : ""}`}
                            />
                          </label>
                        ))}
                      </div>
                      <div className="flex items-center justify-between">
                        <p className="text-xs text-muted-foreground">Select the radio next to the correct option — that&apos;s the marking key.</p>
                        {q.choices.length < 6 && (
                          <button
                            type="button"
                            onClick={() => setQ(i, { choices: [...q.choices, ""] })}
                            className="text-xs text-muted-foreground hover:text-foreground"
                          >
                            + option
                          </button>
                        )}
                      </div>
                        </>
                      )}
                      {q.type === "THEORY" && (
                        <p className="text-xs text-muted-foreground">
                          Candidates write their answer. You mark it later from the marking
                          console — one question across the whole class at a time.
                        </p>
                      )}
                    </div>
                  ))}
                  <div className="flex items-center gap-2">
                    <Button variant="outline" size="sm" onClick={() => setQuestions((qs) => [...qs, emptyQuestion()])}>
                      + Add another question
                    </Button>
                    <Button size="sm" disabled={busy || !qBank} onClick={saveQuestions}>
                      Save {questions.length} question{questions.length === 1 ? "" : "s"}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="space-y-2">
                  <p className="text-xs text-muted-foreground">
                    One question per line:{" "}
                    <code className="rounded bg-muted px-1 py-0.5 text-xs">Prompt | choice A | choice B | choice C | #0</code>{" "}
                    (the #number is the correct choice, counted from 0).
                  </p>
                  <Textarea
                    rows={5}
                    value={qText}
                    onChange={(e) => setQText(e.target.value)}
                    placeholder={"What is 2 + 2? | 3 | 4 | 5 | #1\nCapital of Nigeria? | Lagos | Abuja | Kano | #1"}
                    className="font-mono text-xs"
                  />
                  <Button size="sm" disabled={busy || !qText.trim() || !qBank} onClick={saveQuestions}>
                    Add questions
                  </Button>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Exams</CardTitle>
          <CardDescription>
            Each sitting samples the chosen number of questions from the bank in a fresh order; the timer and the
            marking are enforced by the server. Publishing needs a second approver, and correct answers reach
            students only after you request release and the principal approves.
            {" "}Recording over marks that are already published sends that subject back to draft — it comes off
            report cards until the head teacher and principal approve it again.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {/* REACH. The row is the only route to an exam's results, paper,
              answer key and grade recording, so a cap with no search strands
              every one of them. Both controls narrow in SQL. */}
          <form method="GET" className="flex flex-wrap items-center gap-2">
            <input
              type="search"
              name="q"
              defaultValue={examQuery}
              // A placeholder is not an accessible name — it disappears on
              // focus and screen readers announce the control as unlabelled.
              aria-label="Search every exam by title"
              placeholder="Search every exam by title"
              className="h-8 min-w-52 flex-1 rounded-md border border-border bg-background px-2 text-sm"
            />
            <Button size="sm" variant="outline" type="submit">Search</Button>
            <span className="text-xs text-muted-foreground">
              {examTotal > exams.length
                ? `showing ${exams.length} of ${examTotal}`
                : `${examTotal} exam${examTotal === 1 ? "" : "s"}`}
              {examQuery ? ` matching “${examQuery}”` : ""}
            </span>
          </form>
          {exams.length === 0 && (
            <p className="text-sm text-muted-foreground">
              {examQuery ? `No exam matches “${examQuery}”.` : "No exams yet."}
            </p>
          )}
          {exams.length > 0 && (
            <ul className="space-y-1.5">
              {exams.map((e) => {
                const windowEnded = new Date(e.endAt).getTime() < Date.now();
                const releasable = (e.status === "CLOSED" || windowEnded) && e.answerRelease === "HIDDEN";
                // Results, marking and recording mean nothing before the paper
                // has been approved and opened: a draft has no candidates.
                const opened = e.status === "PUBLISHED" || e.status === "CLOSED";
                return (
                  <li key={e.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-sm">
                    <span>
                      <span className="font-medium">{e.title}</span>{" "}
                      <span className="text-muted-foreground">
                        · {e.questionCount} questions · {e.durationMinutes} min · {dateTime(e.startAt)} → {dateTime(e.endAt)} · {e.sittings} sat
                      </span>{" "}
                      <Badge variant={e.status === "PUBLISHED" ? "default" : e.status === "CLOSED" ? "outline" : "secondary"}>
                        {e.status === "PENDING_APPROVAL" ? "AWAITING APPROVAL" : e.status}
                      </Badge>{" "}
                      {e.answerRelease === "REQUESTED" && <Badge variant="secondary">Answers: awaiting principal</Badge>}
                      {e.answerRelease === "RELEASED" && <Badge variant="default">Answers released</Badge>}
                    </span>
                    <span className="flex gap-2">
                      {e.status === "DRAFT" && (
                        <Button size="sm" disabled={busy} onClick={() => act(() => post(`cbt/exams/${e.id}/request-publish`), `“${e.title}” submitted — a senior colleague (not you) approves it under Approvals, and it opens to candidates at its start time.`)}>
                          Submit for approval
                        </Button>
                      )}
                      {e.status === "PUBLISHED" && (
                        <Button size="sm" variant="outline" disabled={busy} onClick={() => act(() => post(`cbt/exams/${e.id}/status`, { status: "CLOSED" }, "PUT"), `“${e.title}” closed — mark any theory answers, then record to the gradesheet.`)}>
                          Close
                        </Button>
                      )}
                      {releasable && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => act(() => post(`cbt/exams/${e.id}/request-answer-release`), "Answer release requested — awaiting the principal.")}
                        >
                          Request answer release
                        </Button>
                      )}
                      {opened && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={async () => {
                            const res = await act(() => fetch(`/api/sms/cbt/exams/${e.id}/results`), "", false);
                            if (res) setResults((await res.json()) as Serialized<CbtExamResultsDto>);
                          }}
                        >
                          Results
                        </Button>
                      )}
                      {canManage && e.status !== "DRAFT" && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={async () => {
                            const res = await act(() => fetch(`/api/sms/cbt/exams/${e.id}/integrity`), "", false);
                            if (res) setSignals({ title: e.title, rows: (await res.json()) as Serialized<CbtIntegritySummaryDto>[] });
                          }}
                        >
                          Focus &amp; paste signals
                        </Button>
                      )}
                      {/* PRINTABLE PAPER — for an offline sitting, moderation, or
                          a paper archive. Two documents, deliberately: the paper
                          carries no answers and anyone who may see the bank may
                          print it; the key is editors only and the server
                          refuses a reviewer with a 404. Both audited. */}
                      <a
                        href={`/api/sms/cbt/exams/${e.id}/paper.pdf`}
                        className="inline-flex h-8 items-center rounded-md border border-input px-3 text-xs font-medium hover:bg-accent"
                      >
                        Print paper
                      </a>
                      {canManage && (
                        <a
                          href={`/api/sms/cbt/exams/${e.id}/answer-key.pdf`}
                          className="inline-flex h-8 items-center rounded-md border border-destructive/40 px-3 text-xs font-medium text-destructive hover:bg-destructive/10"
                          title="Contains the answer key — do not hand to candidates"
                        >
                          Answer key
                        </a>
                      )}
                      {/* Theory marking: vertical, one question across the class. */}
                      {opened && (
                        <Button size="sm" variant="outline" disabled={busy} onClick={() => setMarking({ id: e.id, title: e.title })}>
                          Mark theory
                        </Button>
                      )}
                      {/* ONE PRESS: Section A + Section B -> each candidate's
                          gradesheet. Refused server-side while marking is open.

                          REPORT WHAT HAPPENED, not that something did. This said
                          "Scores recorded to the gradesheet." on any 2xx without
                          reading the response, so a press that recorded NOTHING —
                          every candidate skipped because the grades were away at
                          head-teacher review — looked exactly like one that
                          recorded the whole class. The teacher would not look
                          again until the exam column came out empty on the
                          report cards. */}
                      {opened && (
                        <Button
                          size="sm"
                          disabled={busy}
                          title="Record before the term's results are submitted for publication — recording over a published result sends it back to draft."
                          onClick={() => void recordGrades(e.id)}
                        >
                          Record to gradesheet
                        </Button>
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
          {/* A cap is only safe if the rest is reachable. Links, not buttons,
              so a page of the console can be shared and bookmarked. */}
          {examTotal > examPageSize && (
            <div className="flex items-center gap-3 text-xs text-muted-foreground">
              {examPage > 1 && (
                <a className="underline hover:text-foreground" href={`/cbt?${new URLSearchParams({ ...(examQuery ? { q: examQuery } : {}), page: String(examPage - 1) })}`}>
                  ← newer
                </a>
              )}
              <span>page {examPage} of {Math.max(1, Math.ceil(examTotal / examPageSize))}</span>
              {examPage * examPageSize < examTotal && (
                <a className="underline hover:text-foreground" href={`/cbt?${new URLSearchParams({ ...(examQuery ? { q: examQuery } : {}), page: String(examPage + 1) })}`}>
                  older →
                </a>
              )}
            </div>
          )}
          <div className="grid gap-2 border-t border-border pt-3 sm:grid-cols-2 lg:grid-cols-3">
            <Input placeholder="Exam title" value={exam.title} onChange={(e) => setExam({ ...exam, title: e.target.value })} />
            <select aria-label="Question bank" value={exam.bankId} onChange={(e) => setExam({ ...exam, bankId: e.target.value, classId: "" })} className="h-9 rounded-md border border-input bg-background px-3 text-sm">
              {banks.map((b) => (
                <option key={b.id} value={b.id}>{b.name}</option>
              ))}
            </select>
            <select aria-label="Class" value={exam.classId} onChange={(e) => setExam({ ...exam, classId: e.target.value })} className="h-9 rounded-md border border-input bg-background px-3 text-sm">
              {options.schoolWide ? <option value="">Whole school</option> : <option value="">Pick your class…</option>}
              {examClasses.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
            {/* TWO SECTIONS, sized independently. Theory 0 = objective-only paper,
                whose result captures only the objective score. */}
            <NumberInput className="tnum" placeholder="Section A — objective questions" value={exam.objectiveCount} onChange={(e) => setExam({ ...exam, objectiveCount: e.target.value.replace(/\D/g, "") })} />
            <NumberInput className="tnum" placeholder="Section B — theory questions (0 = none)" value={exam.theoryCount} onChange={(e) => setExam({ ...exam, theoryCount: e.target.value.replace(/\D/g, "") })} />
            <NumberInput className="tnum" placeholder="Duration (minutes)" value={exam.durationMinutes} onChange={(e) => setExam({ ...exam, durationMinutes: e.target.value.replace(/\D/g, "") })} />
            <div className="grid grid-cols-2 gap-2">
              <Input type="datetime-local" value={exam.startAt} onChange={(e) => setExam({ ...exam, startAt: e.target.value })} />
              <Input type="datetime-local" value={exam.endAt} onChange={(e) => setExam({ ...exam, endAt: e.target.value })} />
            </div>
          </div>
          {availableFailed && (
            <p className="text-xs text-muted-foreground">
              Could not check how many questions this bank holds — the paper is still checked when you create it.
            </p>
          )}
          {available && (
            <p className="text-xs text-muted-foreground">
              This bank holds {available.available} question{available.available === 1 ? "" : "s"} usable for this
              {available.level !== null ? ` class (level ${available.level})` : " paper"}
              {available.byTopic.length > 0 && `: ${available.byTopic.map((t) => `${t.topic} ${t.available}`).join(", ")}`}.
            </p>
          )}
          <Button
            size="sm"
            disabled={busy || !exam.title.trim() || !exam.bankId || !exam.startAt || !exam.endAt || (!options.schoolWide && !exam.classId)}
            onClick={() =>
              act(
                () =>
                  post("cbt/exams", {
                    bankId: exam.bankId,
                    title: exam.title,
                    classId: exam.classId || null,
                    objectiveCount: Number(exam.objectiveCount) || 0,
                    theoryCount: Number(exam.theoryCount) || 0,
                    // Legacy total, kept in step by the server.
                    questionCount: (Number(exam.objectiveCount) || 0) + (Number(exam.theoryCount) || 0),
                    durationMinutes: Number(exam.durationMinutes) || 40,
                    startAt: new Date(exam.startAt).toISOString(),
                    endAt: new Date(exam.endAt).toISOString(),
                  }),
                "Exam created (draft — submit it for approval when ready).",
              )
            }
          >
            Create exam
          </Button>
          {msg && <p className="text-sm text-muted-foreground">{msg}</p>}
        </CardContent>
      </Card>

      {signals && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Focus &amp; paste signals — {signals.title}</CardTitle>
            <CardDescription>
              What the exam room noticed, for a person to weigh. A signal is not a finding: a pupil may have had a good
              reason, and nothing here changes a mark.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {signals.rows.length === 0 ? (
              <p className="text-sm text-muted-foreground">Nobody has sat this exam yet.</p>
            ) : (
              <ul className="divide-y divide-border text-sm">
                {signals.rows.map((r) => (
                  <li key={r.sittingId} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <span>{r.studentName}</span>
                    <span className="text-xs text-muted-foreground">
                      left the exam {r.focusLosses} time{r.focusLosses === 1 ? "" : "s"} ({Math.round(r.awayMs / 1000)}s away) · {r.pastes} large paste{r.pastes === 1 ? "" : "s"}
                      {r.alerted ? " · staff were alerted" : ""}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      )}

      {results && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Results — {results.exam.title}</CardTitle>
            <CardDescription>
              Auto-marked scores for staff review. Any consequence (a grade entry, a follow-up) is a separate,
              deliberate staff action.
            </CardDescription>
          </CardHeader>
          {/* Say it once, loudly, above the table — and explain what the order
              means, because a list that is NOT ranked while it usually is would
              otherwise look like a bug. */}
          {results.provisional && (
            <CardContent className="pt-0">
              <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3">
                <p className="text-sm font-medium">Theory marking is not finished</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Scores marked <span className="font-medium">part-marked</span> show the objective section only —
                  a low figure may be an unmarked script, not a weak one. The table is ordered by submission time
                  until marking completes, because ranking half-marked papers puts the strongest theory
                  candidates last. Recording grades is blocked until every script is marked.
                </p>
              </div>
            </CardContent>
          )}
          <CardContent className="p-0">
            {results.rows.length === 0 ? (
              <p className="px-4 py-4 text-sm text-muted-foreground">No sittings yet.</p>
            ) : (
              <table className="w-full text-sm">
                <tbody>
                  {results.rows.map((r) => (
                    <tr key={r.sittingId} className="border-b border-border last:border-0">
                      <td className="px-4 py-2">{r.studentName}</td>
                      <td className="px-4 py-2">
                        <Badge variant={r.status === "SUBMITTED" ? "secondary" : r.status === "EXPIRED" ? "destructive" : "default"}>
                          {r.status}
                        </Badge>
                        {/* ANSWERED OFFLINE, ARRIVED LATE. Every answer counted
                            was GIVEN within time (the server refuses the rest),
                            but it reached the school after time ended — and a
                            device's clock can be wrong or altered, so a teacher
                            should see it. A fact, never a penalty. */}
                        {r.lateSync && (
                          <span
                            className="ml-2 rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-300"
                            title={`${r.lateSync.answers} answer${r.lateSync.answers === 1 ? "" : "s"} given offline reached the school ${dateTime(r.lateSync.at)}, after time ended. Each was given before time ended, or it was refused.`}
                          >
                            {r.lateSync.answers} sent late (offline)
                          </span>
                        )}
                      </td>
                      <td className="tnum px-4 py-2 text-right font-medium">
                        {r.score != null ? `${r.score} / ${r.total}` : "—"}
                        {/* A provisional score is the OBJECTIVE half only. Shown
                            flat it reads as a weak candidate rather than an
                            unmarked script. */}
                        {r.provisional && (
                          <span className="ml-2 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-400">
                            part-marked
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
