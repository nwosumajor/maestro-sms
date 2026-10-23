"use client";

import * as React from "react";
import type { AcademicSessionDto, ReportCardRemarkDto, Serialized } from "@sms/types";
import { sendSms } from "@/components/game/play-ui";
import { readApiError } from "@/lib/api-error";
import { downloadReportCard } from "@/lib/report-card-download";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

// Report-card remarks + term-scoped PDF generation. A term picker drives both:
// the class-teacher remark (editable by the student's teacher/supervisor or
// staff), the head remark (staff-wide only), and a "generate for this term"
// button that folds the remarks into the PDF. canHead gates the head box; the
// server enforces everything regardless.
//
// THE CLASS-TEACHER BOX TAKES TWO ANSWERS, and only one of them is a role.
// `canWrite` is the `grade.write` permission — which every subject teacher
// holds — and the remark is the CLASS TEACHER's. Supervision is per-pupil, so
// the session cannot answer it; the server does, on the DTO this already
// fetches (`mayWriteClassTeacherRemark`). Until it has loaded the box stays
// hidden: offering a control and withdrawing it reads worse than showing it a
// moment late.
export function RemarksEditor({
  studentId,
  sessions,
  canWrite,
  canHead,
}: {
  studentId: string;
  sessions: Serialized<AcademicSessionDto>[];
  canWrite: boolean;
  canHead: boolean;
}) {
  const terms = sessions.flatMap((s) => s.terms.map((t) => ({ ...t, sessionName: s.name })));
  const [termId, setTermId] = React.useState(terms.find((t) => t.isCurrent)?.id ?? terms[0]?.id ?? "");
  const [ct, setCt] = React.useState("");
  const [head, setHead] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<string | null>(null);
  // WHO wrote each remark. Stored since the table was created and shown nowhere
  // — so two people could overwrite each other's words about a child with no
  // sign of it, and nobody reading the box knew whose judgement it was.
  const [by, setBy] = React.useState<{ ct: string | null; head: string | null }>({ ct: null, head: null });
  const [mayWriteCt, setMayWriteCt] = React.useState(false);

  const load = React.useCallback(async () => {
    if (!termId) return;
    const res = await fetch(`/api/sms/reportcards/${studentId}/remarks?termId=${termId}`, { cache: "no-store" });
    if (res.ok) {
      const data = (await res.json()) as Serialized<ReportCardRemarkDto>;
      setCt(data.classTeacherRemark ?? "");
      setHead(data.headRemark ?? "");
      setBy({ ct: data.classTeacherName ?? null, head: data.headName ?? null });
      setMayWriteCt(data.mayWriteClassTeacherRemark);
    } else {
      setCt("");
      setHead("");
      setBy({ ct: null, head: null });
      setMayWriteCt(false);
    }
  }, [termId, studentId]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const save = async (kind: "class-teacher" | "head") => {
    setBusy(true);
    setMsg(null);
    const remark = kind === "class-teacher" ? ct : head;
    const res = await sendSms("PUT", `reportcards/${studentId}/remarks/${kind}`, { termId, remark });
    setBusy(false);
    setMsg(res.ok ? "Saved." : res.error ?? "Failed.");
  };

  const generate = async () => {
    setBusy(true);
    setMsg(null);
    const r = await downloadReportCard(studentId, termId);
    setBusy(false);
    setMsg(r.ok ? `Saved ${r.filename}.${r.note}` : r.error);
  };

  if (terms.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        Set up an academic session and terms first (Timetable → academic calendar) to add report-card remarks.
      </p>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Report card &amp; remarks</CardTitle>
        <CardDescription>
          Pick a term, add remarks, then generate the PDF. Both print on the card over a signature line, under the
          name of whoever wrote them.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-sm text-muted-foreground">Term</label>
          <select aria-label="Term"
            className="rounded-md border bg-background p-1.5 text-sm"
            value={termId}
            onChange={(e) => setTermId(e.target.value)}
          >
            {terms.map((t) => (
              <option key={t.id} value={t.id}>
                {t.sessionName} · {t.name}
                {t.isCurrent ? " (current)" : ""}
              </option>
            ))}
          </select>
          <Button variant="outline" size="sm" disabled={busy || !termId} onClick={generate}>
            Generate report card (PDF)
          </Button>
        </div>

        {canWrite && mayWriteCt && (
          <div className="space-y-1.5">
            <label className="text-sm font-medium">
              Class teacher&rsquo;s remark
              {by.ct && <span className="ml-2 font-normal text-xs text-muted-foreground">last written by {by.ct}</span>}
            </label>
            <textarea aria-label="Class teacher remark"
              className="w-full rounded-md border bg-background p-2 text-sm"
              rows={2}
              value={ct}
              onChange={(e) => setCt(e.target.value)}
              placeholder="e.g. A diligent student who participates well in class."
            />
            <Button size="sm" disabled={busy || !ct.trim()} onClick={() => save("class-teacher")}>
              Save class teacher&rsquo;s remark
            </Button>
          </div>
        )}

        {canHead && (
          <div className="space-y-1.5">
            <label className="text-sm font-medium">
              Head&rsquo;s remark
              {by.head && <span className="ml-2 font-normal text-xs text-muted-foreground">last written by {by.head}</span>}
            </label>
            <textarea aria-label="Head teacher remark"
              className="w-full rounded-md border bg-background p-2 text-sm"
              rows={2}
              value={head}
              onChange={(e) => setHead(e.target.value)}
              placeholder="e.g. A commendable result — keep it up."
            />
            <Button size="sm" disabled={busy || !head.trim()} onClick={() => save("head")}>
              Save head&rsquo;s remark
            </Button>
          </div>
        )}

        {!(canWrite && mayWriteCt) && !canHead && (
          <div className="rounded-md border bg-muted/40 p-2 text-sm text-muted-foreground">
            {ct && (
              <p>
                <span className="font-medium text-foreground/70">Class teacher:</span> {ct}
              </p>
            )}
            {head && (
              <p>
                <span className="font-medium text-foreground/70">Head:</span> {head}
              </p>
            )}
            {!ct && !head && <p>No remarks recorded for this term yet.</p>}
          </div>
        )}

        {msg && <p className="text-sm text-muted-foreground">{msg}</p>}
      </CardContent>
    </Card>
  );
}
