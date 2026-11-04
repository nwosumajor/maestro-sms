"use client";

// =============================================================================
// The school's question banks, from inside a quiz — write a question once.
// =============================================================================
// IMPORT copies bank questions into this quiz; SAVE copies this quiz's questions
// into a bank, where a CBT exam can draw them. Both go through the ONE
// translation in `@sms/types` (`bankToQuizQuestion` / `quizToBankQuestion`), so
// a question cannot change which answer is right depending on the direction it
// travelled — and each question that cannot travel is NAMED with its reason
// rather than dropped.
//
// The banks are the CBT module's; `/question-banks` opens them to the LMS on
// the CBT routes' own rules (`cbt.manage`, author / subject-teacher scope). A
// reader without that sees a sentence, not an empty picker.
// =============================================================================

import * as React from "react";
import {
  bankToQuizQuestion,
  quizToBankQuestion,
  type CbtBankDto,
  type CbtBankQuestionsDto,
  type QuizQuestionDto,
  type Serialized,
} from "@sms/types";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { readApiError } from "@/lib/api-error";
import { readJson } from "@/lib/read-json";

const newId = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `q${Date.now()}_${Math.random().toString(36).slice(2)}`;

export function QuestionBankPanel({
  questions,
  onImport,
  topicByName,
  topicName,
  subjects,
}: {
  /** The class's subjects — a bank belongs to ONE, and a teacher may open one
   *  only for a subject they teach (the server's rule). */
  subjects: Array<{ subjectId: string; subjectName: string }>;
  questions: QuizQuestionDto[];
  onImport: (qs: QuizQuestionDto[]) => void;
  /** Bank topics are words ("Fractions"); quiz topics are this class's syllabus
   *  weeks. Matched by name, case-insensitively — the one bridge between them. */
  topicByName: (name: string | null | undefined) => string | null;
  topicName: (id: string | null | undefined) => string | null;
}) {
  const [open, setOpen] = React.useState(false);
  const [banks, setBanks] = React.useState<Serialized<CbtBankDto>[] | null>(null);
  const [bankId, setBankId] = React.useState("");
  const [bank, setBank] = React.useState<Serialized<CbtBankQuestionsDto> | null>(null);
  const [picked, setPicked] = React.useState<Set<string>>(new Set());
  const [msg, setMsg] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [reload, setReload] = React.useState(0);
  const [newName, setNewName] = React.useState("");
  const [newSubject, setNewSubject] = React.useState("");

  React.useEffect(() => {
    if (!open || banks !== null) return;
    void (async () => {
      const res = await fetch("/api/sms/question-banks");
      if (!res.ok) {
        setBanks([]);
        setMsg(await readApiError(res, "Question banks are not available to you — they need the permission to manage question banks."));
        return;
      }
      setBanks((await readJson<Serialized<CbtBankDto>[]>(res)) ?? []);
    })();
  }, [open, banks]);

  React.useEffect(() => {
    setBank(null);
    setPicked(new Set());
    if (!bankId) return;
    void (async () => {
      const res = await fetch(`/api/sms/question-banks/${bankId}/questions`);
      if (!res.ok) return setMsg(await readApiError(res));
      setBank(await readJson<Serialized<CbtBankQuestionsDto>>(res));
    })();
  }, [bankId, reload]);

  if (!open) {
    return (
      <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
        Question bank…
      </Button>
    );
  }

  const importPicked = () => {
    if (!bank) return;
    const out: QuizQuestionDto[] = [];
    const skipped: string[] = [];
    for (const q of bank.questions) {
      if (!picked.has(q.id)) continue;
      const r = bankToQuizQuestion(q);
      if (!r.ok) {
        skipped.push(`“${q.prompt.slice(0, 40)}” — ${r.reason}`);
        continue;
      }
      out.push({ ...r.question, id: newId(), topicId: topicByName(q.topic) });
    }
    onImport(out);
    setPicked(new Set());
    setMsg(
      `${out.length} question${out.length === 1 ? "" : "s"} added to this quiz.` +
        (skipped.length ? ` Not added: ${skipped.join("; ")}.` : ""),
    );
  };

  const saveToBank = async () => {
    if (!bankId) return setMsg("Choose the bank to save into.");
    const rows: Array<Record<string, unknown>> = [];
    const skipped: string[] = [];
    for (const [i, q] of questions.entries()) {
      if (!q.prompt.trim()) {
        skipped.push(`Q${i + 1} — it has no question text`);
        continue;
      }
      const r = quizToBankQuestion(q);
      if (!r.ok) {
        skipped.push(`Q${i + 1} — ${r.reason}`);
        continue;
      }
      rows.push({ ...r.question, topic: topicName(q.topicId) ?? undefined });
    }
    if (rows.length === 0) return setMsg(`Nothing to save. ${skipped.join("; ")}`);
    setBusy(true);
    const res = await fetch(`/api/sms/question-banks/${bankId}/questions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ questions: rows }),
    });
    setBusy(false);
    if (!res.ok) return setMsg(await readApiError(res));
    setMsg(
      `${rows.length} saved to the bank — a CBT exam on it can now draw them.` +
        (skipped.length ? ` Not saved: ${skipped.join("; ")}.` : ""),
    );
    setReload((n) => n + 1); // show the bank with the new questions in it
  };

  // A school can teach with the LMS without the CBT exam hall, so a bank must
  // be creatable from HERE — otherwise "import from the bank" has no bank.
  const createBank = async () => {
    if (!newName.trim() || !newSubject) return;
    setBusy(true);
    const res = await fetch("/api/sms/question-banks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: newName.trim(), subjectId: newSubject }),
    });
    setBusy(false);
    if (!res.ok) return setMsg(await readApiError(res));
    const b = await readJson<Serialized<CbtBankDto>>(res);
    if (b) {
      setBanks((cur) => [b, ...(cur ?? [])]);
      setBankId(b.id);
    }
    setNewName("");
    setMsg("Bank created.");
  };

  const sel = "h-9 rounded-md border border-input bg-background px-3 text-sm";
  return (
    <div className="space-y-2 rounded-md border border-dashed border-border p-3">
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <Label className="text-xs">Question bank</Label>
          <select aria-label="Question bank" className={sel} value={bankId} onChange={(e) => setBankId(e.target.value)}>
            <option value="">{banks === null ? "Loading…" : banks.length ? "Choose a bank…" : "No banks"}</option>
            {(banks ?? []).map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
                {b.subject ? ` (${b.subject})` : ""} · {b.questionCount}
              </option>
            ))}
          </select>
        </div>
        <Button type="button" size="sm" variant="outline" disabled={busy || !bankId || questions.length === 0} onClick={saveToBank}>
          Save this quiz&rsquo;s questions to the bank
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>
          Close
        </Button>
      </div>
      {banks !== null && (
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground">New bank…</summary>
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <input
              aria-label="New bank name"
              className={sel}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="e.g. JSS1 Maths — fractions"
            />
            <select aria-label="New bank subject" className={sel} value={newSubject} onChange={(e) => setNewSubject(e.target.value)}>
              <option value="">Subject…</option>
              {subjects.map((s) => (
                <option key={s.subjectId} value={s.subjectId}>
                  {s.subjectName}
                </option>
              ))}
            </select>
            <Button type="button" size="sm" disabled={busy || !newName.trim() || !newSubject} onClick={createBank}>
              Create bank
            </Button>
          </div>
        </details>
      )}
      {bank && (
        <div className="space-y-1">
          {!bank.canEdit && (
            <p className="text-xs text-muted-foreground">
              You can read this bank but not its answer key, so its objective questions cannot be added to a quiz.
            </p>
          )}
          <div className="max-h-56 space-y-1 overflow-y-auto rounded border border-border p-2">
            {bank.questions.length === 0 && <p className="text-xs text-muted-foreground">This bank is empty.</p>}
            {bank.questions.map((q) => (
              <label key={q.id} className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={picked.has(q.id)}
                  onChange={() =>
                    setPicked((s) => {
                      const n = new Set(s);
                      if (n.has(q.id)) n.delete(q.id);
                      else n.add(q.id);
                      return n;
                    })
                  }
                />
                <span>
                  {q.prompt}
                  <span className="text-xs text-muted-foreground">
                    {" "}
                    · {q.type === "THEORY" ? "theory" : `${q.choices.length} choices`}
                    {q.topic ? ` · ${q.topic}` : ""}
                  </span>
                </span>
              </label>
            ))}
          </div>
          <Button type="button" size="sm" disabled={picked.size === 0} onClick={importPicked}>
            Add {picked.size || ""} to this quiz
          </Button>
        </div>
      )}
      {msg && <p className="text-xs text-muted-foreground">{msg}</p>}
    </div>
  );
}
