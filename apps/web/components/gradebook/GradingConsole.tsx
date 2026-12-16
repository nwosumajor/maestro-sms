"use client";

// Subject-teacher grading console. Pick a class → subject → term, then enter the
// four weighted components (exam 60 / midterm 20 / assignment 10 / class note 10)
// for each enrolled student. The weighted total is computed and shown live from
// the SAME pure engine the server uses, but the server RE-computes on save — the
// client figure is display-only. Publish makes a class-subject-term's grades
// visible to students and parents.

import { useChoice } from "@/lib/use-choice";
import type { GradingRosterDto, IdNameDto, AcademicSessionDto, Serialized, GradeComponentKey } from "@sms/types";
import { GRADE_COMPONENTS, GRADE_TOTAL_MAX, gradeComponentMax, computeTermSubjectGrade } from "@sms/types";
import * as React from "react";
import { sendSms } from "@/components/game/play-ui";
import { readApiError } from "@/lib/api-error";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

import { NumberInput } from "@/components/ui/number-input";
import { useOffline } from "@/components/offline/OfflineProvider";
import { useFormat } from "@/components/shell/RegionProvider";
import { recall, remember } from "@/lib/offline/cache";
import { isNetworkFailure } from "@/lib/offline/outbox";

/** How the grading lists are kept on the device for offline entry. */
const subjectsKey = (classId: string) => `class-subjects:${classId}`;
const rosterKey = (classId: string, subjectId: string, termId: string) => `grade-roster:${classId}:${subjectId}:${termId}`;
type Named = Serialized<IdNameDto>;
type Session = Serialized<AcademicSessionDto>;
type Roster = Serialized<GradingRosterDto>;
type Offering = { subjectId: string; subjectName: string; teacherId: string; teacherName: string };
type Draft = { exam: string; midterm: string; assignment: string; classNote: string };

const sel = "h-9 rounded-md border border-input bg-background px-3 text-sm";

const sameDraft = (a: Draft, b: Draft) =>
  a.exam === b.exam && a.midterm === b.midterm && a.assignment === b.assignment && a.classNote === b.classNote;

function toDraft(r: Roster["students"][number]): Draft {
  const v = (n: number | null | undefined) => (n === null || n === undefined ? "" : String(n));
  return {
    exam: v(r.result?.exam),
    midterm: v(r.result?.midterm),
    assignment: v(r.result?.assignment),
    classNote: v(r.result?.classNote),
  };
}

/**
 * The total this row will be SAVED with, previewed as the teacher types.
 *
 * It must be computed with the school's own weighting and letter scale, which
 * ride on the roster. Computing with the platform defaults here — as this did —
 * showed one number while the server stored another, on any school that had set
 * its own weights: the teacher watched a total that was never real.
 */
function livePreview(d: Draft, roster: Roster | null) {
  const num = (s: string) => (s.trim() === "" ? null : Number(s));
  const { total, grade, complete } = computeTermSubjectGrade(
    { exam: num(d.exam), midterm: num(d.midterm), assignment: num(d.assignment), classNote: num(d.classNote) },
    roster?.components,
    roster?.bands,
  );
  const any = [d.exam, d.midterm, d.assignment, d.classNote].some((s) => s.trim() !== "");
  return any ? { total, grade, complete } : { total: null as number | null, grade: null as string | null, complete: false };
}

export function GradingConsole({ classes, sessions }: { classes: Named[]; sessions: Session[] }) {
  const [classId, setClassId] = useChoice(classes.map((x) => x.id));
  const [offerings, setOfferings] = React.useState<Offering[]>([]);
  const [subjectId, setSubjectId] = React.useState("");
  const allTerms = sessions.flatMap((s) => s.terms.map((t) => ({ ...t, sessionName: s.name })));
  const defaultTerm = allTerms.find((t) => t.isCurrent) ?? allTerms[0];
  const [termId, setTermId] = React.useState(defaultTerm?.id ?? "");

  const [roster, setRoster] = React.useState<Roster | null>(null);
  // The school's components, falling back to the platform's only before a roster
  // has loaded (there is nothing to grade against yet at that point).
  const comps = roster?.components ?? GRADE_COMPONENTS;
  const maxOf = (k: GradeComponentKey) =>
    roster?.components.find((c) => c.key === k)?.max ?? gradeComponentMax(k);
  const [drafts, setDrafts] = React.useState<Record<string, Draft>>({});
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<string | null>(null);
  const offline = useOffline();
  const userId = offline?.userId ?? "";
  const { timeOfDay } = useFormat();
  /** When the roster on screen came from this device rather than the server. */
  const [fromDevice, setFromDevice] = React.useState<number | null>(null);

  // Load a class's subject offerings when the class changes — kept on the
  // device so marks can still be entered when the connection drops.
  React.useEffect(() => {
    if (!classId) return;
    let live = true;
    const use = (subs: Offering[]) => {
      if (!live) return;
      setOfferings(subs);
      setSubjectId((cur) => (subs.some((s) => s.subjectId === cur) ? cur : subs[0]?.subjectId ?? ""));
    };
    fetch(`/api/sms/classes/${classId}/subjects`)
      .then(async (r) => {
        const subs = (r.ok ? await r.json() : []) as Offering[];
        if (r.ok && userId) void remember(subjectsKey(classId), userId, subs);
        use(subs);
      })
      .catch(async () => {
        const kept = userId ? await recall<Offering[]>(subjectsKey(classId), userId) : null;
        use(kept?.data ?? []);
      });
    return () => { live = false; };
  }, [classId, userId]);

  // What the server last said each row holds — "unsaved" is a draft that
  // differs from this.
  const savedRef = React.useRef<Record<string, Draft>>({});

  /**
   * `keepUnsaved` is the difference between a refresh and a data loss. Saving
   * one row used to reload the roster and reset EVERY row from the server, so
   * marks typed into the other rows and not yet saved silently vanished. A
   * refresh after a save now keeps any row whose draft still differs from what
   * the server held before it; only a change of class/subject/term starts clean.
   */
  const loadRoster = React.useCallback(async (keepUnsaved = false) => {
    if (!classId || !subjectId || !termId) { setRoster(null); return; }
    setBusy(true);
    if (!keepUnsaved) setMsg(null);
    setFromDevice(null);
    try {
      let res: Response;
      try {
        res = await fetch(`/api/sms/term-results/roster?classId=${classId}&subjectId=${subjectId}&termId=${termId}`);
      } catch (e) {
        // NO CONNECTION: the roster this device kept — the marks as they stood
        // when it was fetched. A mark saved from it carries those values, and
        // the server refuses one that somebody has changed since.
        const kept = isNetworkFailure(e) && userId ? await recall<Roster>(rosterKey(classId, subjectId, termId), userId) : null;
        if (!kept) {
          setRoster(null);
          setMsg("No connection, and this class's marks were not saved on this device. Open them while connected to keep a copy.");
          return;
        }
        if (!keepUnsaved) {
          savedRef.current = Object.fromEntries(kept.data.students.map((s) => [s.studentId, toDraft(s)]));
          setDrafts(savedRef.current);
        }
        setRoster(kept.data);
        setFromDevice(kept.savedAt);
        return;
      }
      if (!res.ok) {
        setRoster(null);
        setMsg(await readApiError(res, res.status === 404 ? "You can't grade this subject, or it doesn't exist." : undefined));
        return;
      }
      const data = (await res.json()) as Roster;
      if (userId) void remember(rosterKey(classId, subjectId, termId), userId, data);
      const before = savedRef.current;
      const fresh: Record<string, Draft> = Object.fromEntries(data.students.map((s) => [s.studentId, toDraft(s)]));
      savedRef.current = fresh;
      setRoster(data);
      setDrafts((cur) =>
        Object.fromEntries(
          data.students.map((s) => {
            const mine = cur[s.studentId];
            const prev = before[s.studentId];
            const unsaved = keepUnsaved && mine !== undefined && prev !== undefined && !sameDraft(mine, prev);
            return [s.studentId, unsaved ? mine : fresh[s.studentId]];
          }),
        ),
      );
    } catch {
      setMsg("The roster did not load — check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }, [classId, subjectId, termId, userId]);

  React.useEffect(() => { void loadRoster(); }, [loadRoster]);

  const locked = (s: Roster["students"][number]) => s.result?.status === "PENDING_APPROVAL";
  const unsavedIds = (roster?.students ?? [])
    .filter((s) => {
      const d = drafts[s.studentId];
      const was = savedRef.current[s.studentId];
      return !locked(s) && d !== undefined && was !== undefined && !sameDraft(d, was);
    })
    .map((s) => s.studentId);

  const setField = (studentId: string, key: keyof Draft, value: string) =>
    setDrafts((d) => ({ ...d, [studentId]: { ...d[studentId], [key]: value } }));

  const nameOf = (id: string) => roster?.students.find((s) => s.studentId === id)?.studentName ?? "a pupil";
  // SEND ONLY WHAT THE TEACHER CHANGED. Sending all four from the draft let a
  // console opened before a CBT push overwrite the exam mark it recorded: the
  // exam box still held its old blank, so saving the midterm sent `exam: null`.
  // The server keeps any component not sent; this is the client's half.
  const saveOne = (studentId: string) => {
    const d = drafts[studentId];
    const was = savedRef.current[studentId];
    const num = (s: string) => (s.trim() === "" ? null : Number(s));
    const changed = (["exam", "midterm", "assignment", "classNote"] as const).filter((k) => !was || d[k] !== was[k]);
    const body = {
      termId, classId, subjectId, studentId,
      ...Object.fromEntries(changed.map((k) => [k, num(d[k])])),
    };
    return sendSms("POST", "term-results", body).catch(async (e: unknown) => {
      if (!offline || !isNetworkFailure(e)) return { ok: false, status: 0, data: null, error: "did not reach the server", queued: false };
      // NO CONNECTION: kept on the device with what each changed mark WAS, so
      // the server refuses it rather than overwrite a mark changed meanwhile.
      const subject = offerings.find((o) => o.subjectId === subjectId)?.subjectName ?? "subject";
      await offline.save({
        path: "term-results",
        body: { ...body, expected: Object.fromEntries(changed.map((k) => [k, was ? num(was[k]) : null])) },
        label: `Marks — ${nameOf(studentId)}, ${subject}`,
      });
      savedRef.current = { ...savedRef.current, [studentId]: d };
      return { ok: false, status: 0, data: null, error: null, queued: true };
    });
  };

  /** Save the given rows, then ONE refresh — and say exactly what did not save. */
  const saveRows = async (ids: string[]) => {
    if (ids.length === 0) return;
    setBusy(true); setMsg(null);
    const failed: string[] = [];
    let queued = 0;
    try {
      for (const id of ids) {
        const res = await saveOne(id);
        if ("queued" in res && res.queued) queued++;
        else if (!res.ok) failed.push(`${nameOf(id)}: ${res.error ?? `failed (${res.status})`}`);
      }
    } finally {
      setBusy(false);
    }
    const saved = ids.length - failed.length - queued;
    // A refresh needs the server; with work queued there is none to ask.
    if (queued === 0) await loadRoster(true);
    const parts = [
      saved > 0 ? `Saved ${saved} pupil${saved === 1 ? "" : "s"}.` : "",
      queued > 0 ? `No connection — ${queued} saved on this device and sent automatically when the connection returns.` : "",
      failed.length > 0 ? `Not saved — ${failed.join("; ")}.` : "",
    ].filter(Boolean);
    setMsg(parts.join(" "));
  };

  const publish = async () => {
    // Unsaved marks are not on the server, so they would not be in the batch.
    if (unsavedIds.length > 0) {
      setMsg(`Save your ${unsavedIds.length} unsaved change${unsavedIds.length === 1 ? "" : "s"} first — they are not included until saved.`);
      return;
    }
    // Marks entered offline are not on the server until they sync, so the batch
    // sent for approval would silently leave them out.
    if (offline && (offline.waiting > 0 || offline.attention > 0)) {
      setMsg(
        `${offline.waiting + offline.attention} item${offline.waiting + offline.attention === 1 ? " is" : "s are"} still waiting to sync on this device (see the bar at the top). Publish once they have reached the school, so none are left out.`,
      );
      return;
    }
    const blankNow = (roster?.students ?? []).filter((s) => {
      const r = s.result;
      return r?.status === "DRAFT" && [r.exam, r.midterm, r.assignment, r.classNote].some((v) => v === null || v === undefined);
    }).length;
    const warn = blankNow > 0
      ? `\n\n${blankNow} pupil${blankNow === 1 ? " has" : "s have"} a component still blank — a blank counts as ZERO once published.`
      : "";
    if (!confirm(`Submit these grades for publication? The head teacher and then the principal must approve before students and parents can see them.${warn}`)) return;
    setBusy(true); setMsg(null);
    const res = await sendSms<{ submitted?: number; incomplete?: number }>("POST", "term-results/publish", { classId, subjectId, termId })
      .catch(() => ({ ok: false, status: 0, data: null, error: "The request did not reach the server — try again." }));
    setBusy(false);
    if (res.ok) {
      const n = res.data?.submitted ?? 0;
      const blank = res.data?.incomplete ?? 0;
      await loadRoster(true);
      setMsg(
        `Submitted ${n} grade${n === 1 ? "" : "s"} for approval — they go live, and families are told, once the head teacher and then the principal approve.` +
          (blank > 0 ? ` ${blank} still ha${blank === 1 ? "s" : "ve"} a blank component, which will count as zero.` : ""),
      );
    } else setMsg(res.error ?? `Submission failed (${res.status}).`);
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Grade a subject</CardTitle>
        <CardDescription>
          {/* The maxima shown are the SCHOOL's, off the loaded roster — the same
              ones the save enforces. Printing the platform's here told a teacher
              their exam was out of 60 while the server accepted 70. */}
          Enter each score out of its maximum — {comps.map((c) => `${c.label} /${c.max}`).join(" · ")}. The four
          add up to the term total /{GRADE_TOTAL_MAX}, computed automatically.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-end gap-2">
          <select aria-label="Class" value={classId} onChange={(e) => setClassId(e.target.value)} className={sel}>
            {classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <select aria-label="Subject" value={subjectId} onChange={(e) => setSubjectId(e.target.value)} className={sel}>
            {offerings.length === 0 && <option value="">No subjects offered</option>}
            {offerings.map((o) => <option key={o.subjectId} value={o.subjectId}>{o.subjectName}</option>)}
          </select>
          <select aria-label="Term" value={termId} onChange={(e) => setTermId(e.target.value)} className={sel}>
            {allTerms.length === 0 && <option value="">No terms defined</option>}
            {allTerms.map((t) => <option key={t.id} value={t.id}>{t.sessionName} — {t.name}</option>)}
          </select>
        </div>

        {sessions.length === 0 && (
          <p className="rounded-md border border-border bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
            No academic sessions or terms exist yet. An admin must create a session and its terms first (Admin → Academic calendar).
          </p>
        )}

        {roster && (
          <>
            <div className="overflow-x-auto rounded-xl border border-border/70 bg-card shadow-card">
              <table className="w-full border-collapse text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-muted-foreground">
                    <th className="px-3 py-2.5 font-medium">Student</th>
                    {/* The SCHOOL's labels and maxima — the same ones the inputs
                        and the save enforce. These read the platform's, so a
                        school marking its exam out of 70 saw "/60" above a box
                        that accepted 70. */}
                    {comps.map((c) => (
                      <th key={c.key} className="px-2 py-2.5 font-medium">{c.label}<span className="text-muted-foreground/60"> /{c.max}</span></th>
                    ))}
                    <th className="px-3 py-2.5 font-medium">Total</th>
                    <th className="px-3 py-2.5 font-medium">Position</th>
                    <th className="px-3 py-2.5 font-medium">Status</th>
                    <th className="px-3 py-2.5"></th>
                  </tr>
                </thead>
                <tbody>
                  {roster.students.map((s) => {
                    const d = drafts[s.studentId] ?? { exam: "", midterm: "", assignment: "", classNote: "" };
                    const pv = livePreview(d, roster);
                    return (
                      <tr key={s.studentId} className="border-b border-border last:border-0">
                        <td className="whitespace-nowrap px-3 py-2">
                          <div className="font-medium">{s.studentName}</div>
                          {s.admissionNumber && <div className="text-xs text-muted-foreground">{s.admissionNumber}</div>}
                        </td>
                        {(["exam", "midterm", "assignment", "classNote"] as const).map((k) => (
                          <td key={k} className="px-2 py-2">
                            <NumberInput decimals={2} min={0} max={maxOf(k)} value={d[k]} className="h-8 w-16 text-xs"
                              aria-label={`${s.studentName} ${k}`}
                              disabled={locked(s)}
                              onChange={(e) => setField(s.studentId, k, e.target.value)} />
                          </td>
                        ))}
                        <td className="whitespace-nowrap px-3 py-2 font-medium">
                          {pv.total === null ? "—" : `${pv.total} (${pv.grade})`}
                          {!pv.complete && pv.total !== null && <span className="ml-1 text-xs text-muted-foreground">partial</span>}
                        </td>
                        <td className="px-3 py-2 font-medium">{s.position ?? "—"}</td>
                        <td className="px-3 py-2 text-xs">
                          <span className={s.result?.status === "PUBLISHED" ? "text-primary" : s.result?.status === "PENDING_APPROVAL" ? "text-amber-600 dark:text-amber-500" : "text-muted-foreground"}>
                            {s.result?.status === "PENDING_APPROVAL" ? "AWAITING APPROVAL" : s.result?.status ?? "—"}
                          </span>
                        </td>
                        <td className="px-3 py-2">
                          {/* Locked while the batch awaits approval — the server
                              refuses an edit then, so the control is absent rather
                              than a button that fails. */}
                          {!locked(s) && (
                            <Button size="sm" variant={unsavedIds.includes(s.studentId) ? "default" : "outline"} className="h-7 text-xs"
                              disabled={busy} onClick={() => void saveRows([s.studentId])}>
                              Save
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {roster.students.length === 0 && (
                    <tr><td colSpan={comps.length + 5} className="px-3 py-4 text-muted-foreground">No students enrolled in this class.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
            {roster.students.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex flex-wrap gap-2">
                  <Button variant="outline" disabled={busy || unsavedIds.length === 0} onClick={() => void saveRows(unsavedIds)}>
                    {unsavedIds.length > 0 ? `Save all changes (${unsavedIds.length})` : "No unsaved changes"}
                  </Button>
                  <Button disabled={busy} onClick={() => void publish()}>Submit saved grades for publication</Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Publication is approved in two stages — head teacher, then principal — before families can see the grades.
                  Grades awaiting approval are locked; editing an already-published grade sends it back through approval.
                </p>
              </div>
            )}
          </>
        )}
        {fromDevice !== null && (
          <p className="text-sm text-amber-700 dark:text-amber-300">
            Offline — showing the marks saved on this device at {timeOfDay(new Date(fromDevice).toISOString())}. Marks you save now are sent
            when the connection returns, and refused (with the reason) if somebody changed the same mark meanwhile.
          </p>
        )}
        {msg && <p className="text-sm text-muted-foreground">{msg}</p>}
      </CardContent>
    </Card>
  );
}
