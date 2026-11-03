"use client";

// =============================================================================
// Topic mastery — which syllabus topics each pupil, and the class, has got.
// =============================================================================
// From the class's quizzes, counted per question against the topic it is
// tagged with (or the quiz's own topic). A SIGNAL for what to re-teach, never
// a mark: nothing here is written anywhere (Golden Rule #8). Scoped by the
// server exactly as the gradebook push is.
// =============================================================================

import * as React from "react";
import type { MasteryReportDto, Serialized } from "@sms/types";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { readApiError } from "@/lib/api-error";
import { readJson } from "@/lib/read-json";

type Subject = { subjectId: string; subjectName: string };
type Term = { id: string; name: string; sessionName: string; isCurrent?: boolean };

/** A cell's shade: weak topics stand out, and "no evidence" is not "zero". */
function tone(p: number | null): string {
  if (p === null) return "text-muted-foreground";
  if (p < 50) return "bg-destructive/15 text-destructive";
  if (p < 70) return "bg-amber-500/15";
  return "bg-emerald-500/15";
}

export function MasteryReport({ classId }: { classId: string }) {
  const [subjects, setSubjects] = React.useState<Subject[]>([]);
  const [terms, setTerms] = React.useState<Term[]>([]);
  const [subjectId, setSubjectId] = React.useState("");
  const [termId, setTermId] = React.useState("");
  const [data, setData] = React.useState<Serialized<MasteryReportDto> | null>(null);
  const [msg, setMsg] = React.useState<string | null>(null);

  React.useEffect(() => {
    void (async () => {
      const [s, ses] = await Promise.all([fetch(`/api/sms/classes/${classId}/subjects`), fetch(`/api/sms/academic/sessions`)]);
      if (s.ok) {
        const seen = new Map<string, string>();
        for (const r of (await readJson<Subject[]>(s)) ?? []) if (!seen.has(r.subjectId)) seen.set(r.subjectId, r.subjectName);
        setSubjects([...seen].map(([id, name]) => ({ subjectId: id, subjectName: name })));
      }
      if (ses.ok) {
        const flat: Term[] = [];
        for (const sess of (await readJson<Array<{ name: string; terms?: Array<{ id: string; name: string; isCurrent?: boolean }> }>>(ses)) ?? []) {
          for (const t of sess.terms ?? []) flat.push({ id: t.id, name: t.name, sessionName: sess.name, isCurrent: t.isCurrent });
        }
        setTerms(flat);
        const current = flat.find((t) => t.isCurrent);
        if (current) setTermId(current.id);
      }
      if (!s.ok || !ses.ok) setMsg("The class's subjects or terms could not be loaded.");
    })();
  }, [classId]);

  React.useEffect(() => {
    setData(null);
    if (!subjectId || !termId) return;
    void (async () => {
      setMsg(null);
      const res = await fetch(`/api/sms/classes/${classId}/mastery?${new URLSearchParams({ subjectId, termId })}`);
      if (!res.ok) {
        // The server's reason first; the hint only when it gives none (a
        // scoped read 404s rather than say why — 404-not-403).
        return setMsg(await readApiError(res, "You can see topic mastery for subjects you teach in this class."));
      }
      setData(await readJson<Serialized<MasteryReportDto>>(res));
    })();
  }, [classId, subjectId, termId]);

  const sel = "h-9 rounded-md border border-input bg-background px-3 text-sm";
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Topic mastery</CardTitle>
        <CardDescription>
          How each pupil did on each topic of the scheme of work, from this class&rsquo;s quizzes. Tag questions with a
          topic when you write them (or tag the whole quiz). A guide to what to re-teach — never a mark.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1">
            <Label className="text-xs">Subject</Label>
            <select aria-label="Subject" className={sel} value={subjectId} onChange={(e) => setSubjectId(e.target.value)}>
              <option value="">Choose…</option>
              {subjects.map((s) => (
                <option key={s.subjectId} value={s.subjectId}>
                  {s.subjectName}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <Label className="text-xs">Term</Label>
            <select aria-label="Term" className={sel} value={termId} onChange={(e) => setTermId(e.target.value)}>
              <option value="">Choose…</option>
              {terms.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.sessionName} · {t.name}
                </option>
              ))}
            </select>
          </div>
        </div>
        {msg && <p className="text-sm text-muted-foreground">{msg}</p>}
        {data &&
          (data.topics.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              This subject has no scheme of work for that term, so there are no topics to measure against.
            </p>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-border text-left">
                      <th className="py-1.5 pr-3 font-medium">Pupil</th>
                      {data.topics.map((t) => (
                        <th key={t.topicId} className="px-2 py-1.5 font-medium" title={`${t.questionCount} question(s)`}>
                          Wk {t.week}
                          <span className="block font-normal text-muted-foreground">{t.topic}</span>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    <tr className="border-b border-border font-medium">
                      <td className="py-1.5 pr-3">Class</td>
                      {data.topics.map((t) => (
                        <td key={t.topicId} className={`px-2 py-1.5 text-center ${tone(t.classPercent)}`}>
                          {t.questionCount === 0 ? "not tested" : t.classPercent === null ? "—" : `${t.classPercent}%`}
                        </td>
                      ))}
                    </tr>
                    {data.pupils.map((p) => (
                      <tr key={p.studentId} className="border-b border-border/50">
                        <td className="py-1.5 pr-3">{p.studentName}</td>
                        {data.topics.map((t) => {
                          const c = p.cells[t.topicId];
                          return (
                            <td
                              key={t.topicId}
                              className={`px-2 py-1.5 text-center ${tone(c?.percent ?? null)}`}
                              title={c && c.possible ? `${c.earned} of ${c.possible} marks` : "no attempt on this topic"}
                            >
                              {c?.percent === null || c === undefined ? "—" : `${c.percent}%`}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="text-xs text-muted-foreground">
                — means no attempt yet on that topic, which is not the same as scoring nothing. Essays count once marked.
                {data.untaggedQuestions > 0 &&
                  ` ${data.untaggedQuestions} question(s) are in quizzes with no topic, so they count towards none.`}
              </p>
            </>
          ))}
      </CardContent>
    </Card>
  );
}
