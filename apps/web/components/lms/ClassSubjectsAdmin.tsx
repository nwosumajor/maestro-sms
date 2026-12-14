"use client";

import { validChoice } from "@/lib/use-choice";
import type { ClassDto, SubjectDto, UserSummaryDto, Serialized } from "@sms/types";
import { interpretApiError } from "@/lib/api-error";
import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { personLabel } from "@/lib/people";
import { readApiError } from "@/lib/api-error";

import { NumberInput } from "@/components/ui/number-input";
type Cls = Serialized<ClassDto>;
type Subj = Serialized<SubjectDto>;
type User = Serialized<UserSummaryDto>;

export function ClassSubjectsAdmin({
  classes,
  subjects,
  users,
  rooms,
}: {
  classes: Cls[];
  subjects: Subj[];
  users: User[];
  /** Room directory for the offering's fixed-room (CSP) input; [] hides it. */
  rooms: { id: string; name: string }[];
}) {
  const router = useRouter();
  const [msg, setMsg] = React.useState<string | null>(null);
  const teachers = users.filter((u) => u.roles.includes("teacher"));
  // The class supervisor is the FORM TEACHER — pick from teachers only, never
  // the mixed school directory (students/parents must not appear here).
  const staff = teachers;
  const sel = "h-9 rounded-md border border-input bg-background px-3 text-sm";

  const send = async (method: "POST" | "PUT" | "DELETE", path: string, body: unknown, ok: string) => {
    const res = await fetch(`/api/sms${path}`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.ok) {
      setMsg(ok);
      router.refresh();
    } else {
      // Surface the API's message (e.g. why a class can't be deleted).
      let detail = "";
      try {
        const j = (await res.json()) as { message?: string | string[] };
        detail = Array.isArray(j.message) ? j.message.join(", ") : j.message ?? "";
      } catch { /* ignore */ }
      setMsg(interpretApiError(res.status, detail || null));
    }
    return res.ok;
  };

  const [subj, setSubj] = React.useState({ name: "", code: "" });
  const [cs, setCs] = React.useState({
    classId: classes[0]?.id ?? "",
    subjectId: subjects[0]?.id ?? "",
    teacherId: teachers[0]?.id ?? "",
    lessonsPerWeek: "",
    preferredRoomId: "",
    // Off by default: a roster edit should not rewrite a published timetable
    // unless somebody asks it to.
    moveLessons: false,
  });
  // Each held id is re-checked against its list on every render (validChoice):
  // a class deleted or created on this page must not leave a form showing one
  // class and sending another. See lib/use-choice.ts.
  const classIds = classes.map((c) => c.id);
  const [supHeld, setSup] = React.useState({ classId: "", supervisorId: "" });
  const sup = { ...supHeld, classId: validChoice(supHeld.classId, classIds), supervisorId: validChoice(supHeld.supervisorId, staff.map((u) => u.id)) };
  const [progHeld, setProg] = React.useState({ classId: "", level: "", nextClassId: "", capacity: "" });
  const prog = { ...progHeld, classId: validChoice(progHeld.classId, classIds) };
  const [manageHeld, setManage] = React.useState({ classId: "", newName: "" });
  const manage = { ...manageHeld, classId: validChoice(manageHeld.classId, classIds) };
  const [subjFixHeld, setSubjFix] = React.useState({ subjectId: "", newName: "" });
  const subjFix = { ...subjFixHeld, subjectId: validChoice(subjFixHeld.subjectId, subjects.map((x) => x.id)) };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Subjects, teachers &amp; progression</CardTitle>
        <CardDescription>
          Build the subject catalog, assign a teacher per class-subject, set a class supervisor, and define the
          class level + the class students promote into.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* Create subject */}
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (await send("POST", "/subjects", { name: subj.name, code: subj.code || undefined }, "Subject created."))
              setSubj({ name: "", code: "" });
          }}
          className="flex flex-wrap items-end gap-2"
        >
          <div className="space-y-1.5"><Label htmlFor="su-name">New subject</Label><Input id="su-name" value={subj.name} onChange={(e) => setSubj({ ...subj, name: e.target.value })} placeholder="Mathematics" required /></div>
          <div className="space-y-1.5"><Label htmlFor="su-code">Code</Label><Input id="su-code" value={subj.code} onChange={(e) => setSubj({ ...subj, code: e.target.value })} placeholder="MTH" className="w-24" /></div>
          <Button type="submit" size="sm">Add subject</Button>
        </form>

        {/* Assign subject + teacher to a class */}
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            // The response says whether this REPLACED somebody and how many
            // placed lessons still name them. Reporting "Assigned." either way
            // is how a Physics teacher gets swapped out without anyone noticing.
            const res = await fetch(`/api/sms/classes/${cs.classId}/subjects`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                subjectId: cs.subjectId,
                teacherId: cs.teacherId,
                // CSP timetable inputs — omitted when blank so re-assigning a
                // teacher never silently resets a stored quota/room.
                ...(cs.lessonsPerWeek !== "" ? { lessonsPerWeek: Number(cs.lessonsPerWeek) } : {}),
                ...(cs.preferredRoomId !== "" ? { preferredRoomId: cs.preferredRoomId } : {}),
                moveScheduledLessons: cs.moveLessons,
              }),
            });
            if (!res.ok) { setMsg(await readApiError(res)); return; }
            const out = (await res.json()) as {
              replacedTeacherName?: string | null;
              scheduledLessons?: number;
              movedLessons?: number;
            };
            setMsg(
              !out.replacedTeacherName
                ? "Subject teacher assigned."
                : out.movedLessons
                  ? `Replaced ${out.replacedTeacherName}. ${out.movedLessons} scheduled lesson${out.movedLessons === 1 ? "" : "s"} moved across.`
                  : out.scheduledLessons
                    ? `Replaced ${out.replacedTeacherName} — but ${out.scheduledLessons} scheduled lesson${out.scheduledLessons === 1 ? " still names" : "s still name"} them. Tick "move scheduled lessons" to bring them across.`
                    : `Replaced ${out.replacedTeacherName}.`,
            );
            router.refresh();
          }}
          className="flex flex-wrap items-end gap-2 border-t border-border pt-4"
        >
          <Label className="w-full">Assign subject + teacher to a class</Label>
          <p className="w-full text-xs text-muted-foreground">
            Lessons/week and a fixed room feed the timetable auto-generator (leave blank to keep the
            stored values — the quota defaults to 2).
          </p>
          <select aria-label="Class" value={cs.classId} onChange={(e) => setCs({ ...cs, classId: e.target.value })} className={sel}>
            {classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <select aria-label="Subject" value={cs.subjectId} onChange={(e) => setCs({ ...cs, subjectId: e.target.value })} className={sel}>
            {subjects.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
          <select aria-label="Teacher" value={cs.teacherId} onChange={(e) => setCs({ ...cs, teacherId: e.target.value })} className={sel}>
            {teachers.map((t) => <option key={t.id} value={t.id}>{personLabel(t)}</option>)}
          </select>
          <NumberInput
            aria-label="Lessons per week"
            min={1}
            max={15}
            value={cs.lessonsPerWeek}
            onChange={(e) => setCs({ ...cs, lessonsPerWeek: e.target.value })}
            placeholder="Lessons/wk"
            className="w-28"
          />
          {rooms.length > 0 && (
            <select aria-label="Fixed room" value={cs.preferredRoomId} onChange={(e) => setCs({ ...cs, preferredRoomId: e.target.value })} className={sel}>
              <option value="">Any room</option>
              {rooms.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </select>
          )}
          <label className="mb-2 flex items-center gap-1.5 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={cs.moveLessons}
              onChange={(e) => setCs({ ...cs, moveLessons: e.target.checked })}
            />
            Move scheduled lessons to the new teacher
          </label>
          <Button type="submit" size="sm" variant="outline" disabled={!cs.subjectId || !cs.teacherId}>Assign</Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={!cs.classId || !cs.subjectId}
            onClick={async () => {
              await send("DELETE", `/classes/${cs.classId}/subjects/${cs.subjectId}`, undefined, "Offering removed.");
            }}
          >
            Remove offering
          </Button>
        </form>

        {/* Copy a stream's subject set across its arms */}
        <div className="space-y-1.5 border-t border-border pt-4">
          <Label className="w-full">Copy subjects to the other arms</Label>
          <p className="text-xs text-muted-foreground">
            Set one arm up correctly, then apply it to every other arm of the same year and stream. Subjects copy;
            an arm that already offers a subject keeps its own teacher, so this is safe to run twice.
          </p>
          <div className="flex flex-wrap items-end gap-2">
            <select aria-label="Copy from" value={cs.classId} onChange={(e) => setCs({ ...cs, classId: e.target.value })} className={sel}>
              {classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={async () => {
                const from = classes.find((c) => c.id === cs.classId)?.name ?? "this class";
                if (!confirm(`Copy every subject on ${from} to the other arms of its stream?`)) return;
                await send("POST", `/classes/${cs.classId}/subjects/copy-to-arms`, undefined, "Subjects copied.");
              }}
            >
              Copy to other arms
            </Button>
          </div>
        </div>

        {/* Class supervisor */}
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            // CHANGE, never CLEAR. Every class must have a class teacher —
            // they take its register and answer for it — so the API refuses to
            // remove the last one, and an affordance that always 400s is worse
            // than none. Replacing is how a school hands the class over.
            await send(
              "PUT",
              `/classes/${sup.classId}`,
              { supervisorId: sup.supervisorId },
              "Class teacher set.",
            );
          }}
          className="flex flex-wrap items-end gap-2 border-t border-border pt-4"
        >
          <Label className="w-full">Class teacher (form teacher / supervisor)</Label>
          <select aria-label="Class" value={sup.classId} onChange={(e) => setSup({ ...sup, classId: e.target.value })} className={sel}>
            {classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <select aria-label="Supervisor" value={sup.supervisorId} onChange={(e) => setSup({ ...sup, supervisorId: e.target.value })} className={sel}>
            <option value="">— choose —</option>
            {staff.map((s) => <option key={s.id} value={s.id}>{personLabel(s)}</option>)}
          </select>
          <Button type="submit" size="sm" variant="outline" disabled={!sup.supervisorId}>Set class teacher</Button>
        </form>
        <p className="-mt-2 text-xs text-muted-foreground">
          The class teacher, the form teacher and the class supervisor are one person: they take the class
          register, and they check subject selections and pupil profiles before the school admin does. Every
          class must have one — you can hand a class over to somebody else, but not leave it with nobody.
        </p>

        {/* Class progression: level + next class */}
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            await send("PUT", `/classes/${prog.classId}`, {
              level: prog.level === "" ? null : Number(prog.level),
              nextClassId: prog.nextClassId || null,
              capacity: prog.capacity === "" ? null : Number(prog.capacity),
            }, "Progression updated.");
          }}
          className="flex flex-wrap items-end gap-2 border-t border-border pt-4"
        >
          <Label className="w-full">Class progression &amp; capacity</Label>
          <select aria-label="Class" value={prog.classId} onChange={(e) => setProg({ ...prog, classId: e.target.value })} className={sel}>
            {classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <NumberInput aria-label="Level" value={prog.level} onChange={(e) => setProg({ ...prog, level: e.target.value })} placeholder="Level" className="w-20" />
          <select aria-label="Next class" value={prog.nextClassId} onChange={(e) => setProg({ ...prog, nextClassId: e.target.value })} className={sel}>
            <option value="">— final class (graduates) —</option>
            {classes.filter((c) => c.id !== prog.classId).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <NumberInput aria-label="Capacity" value={prog.capacity} onChange={(e) => setProg({ ...prog, capacity: e.target.value })} placeholder="Capacity" className="w-24" />
          <Button type="submit" size="sm" variant="outline">Save</Button>
        </form>

        {/* Fix a mistake: rename a class, or delete a duplicate created in error */}
        <div className="flex flex-wrap items-end gap-2 border-t border-border pt-4">
          <Label className="w-full">Rename or remove a class</Label>
          <select
            aria-label="Class to fix"
            value={manage.classId}
            onChange={(e) => setManage({ ...manage, classId: e.target.value })}
            className={sel}
          >
            {classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <Input
            aria-label="New class name"
            value={manage.newName}
            onChange={(e) => setManage({ ...manage, newName: e.target.value })}
            placeholder="Correct class name"
            className="w-48"
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!manage.classId || !manage.newName.trim()}
            onClick={async () => {
              if (await send("PUT", `/classes/${manage.classId}`, { name: manage.newName.trim() }, "Class renamed."))
                setManage({ ...manage, newName: "" });
            }}
          >
            Rename
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={!manage.classId}
            onClick={async () => {
              const c = classes.find((x) => x.id === manage.classId);
              if (!confirm(`Delete the class "${c?.name ?? ""}"? This only works if it has no students, teachers, timetable or other data.`)) return;
              await send("DELETE", `/classes/${manage.classId}`, undefined, "Class deleted.");
            }}
          >
            Delete
          </Button>
          <p className="w-full text-xs text-muted-foreground">
            Deleting is allowed only for an EMPTY class (e.g. a duplicate). If it already has students, timetable or
            other data, rename it instead.
          </p>
        </div>

        {/* Rename / delete a SUBJECT (duplicate cleanup) */}
        <div className="flex flex-wrap items-end gap-2 border-t border-border pt-4">
          <Label className="w-full">Rename or remove a subject</Label>
          <select
            aria-label="Subject to fix"
            value={subjFix.subjectId}
            onChange={(e) => setSubjFix({ ...subjFix, subjectId: e.target.value })}
            className={sel}
          >
            {subjects.map((s) => <option key={s.id} value={s.id}>{s.name}{s.code ? ` (${s.code})` : ""}</option>)}
          </select>
          <Input
            aria-label="New subject name"
            value={subjFix.newName}
            onChange={(e) => setSubjFix({ ...subjFix, newName: e.target.value })}
            placeholder="Correct subject name"
            className="w-48"
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!subjFix.subjectId || !subjFix.newName.trim()}
            onClick={async () => {
              if (await send("PUT", `/subjects/${subjFix.subjectId}`, { name: subjFix.newName.trim() }, "Subject renamed."))
                setSubjFix({ ...subjFix, newName: "" });
            }}
          >
            Rename
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={!subjFix.subjectId}
            onClick={async () => {
              const s = subjects.find((x) => x.id === subjFix.subjectId);
              if (!confirm(`Delete the subject "${s?.name ?? ""}"? This only works if no class offers it.`)) return;
              await send("DELETE", `/subjects/${subjFix.subjectId}`, undefined, "Subject deleted.");
            }}
          >
            Delete
          </Button>
          <p className="w-full text-xs text-muted-foreground">
            Deleting is allowed only for a subject no class offers (e.g. a duplicate). If classes already offer it,
            rename it instead — offerings follow the subject automatically.
          </p>
        </div>

        {msg && <p className="text-sm text-muted-foreground">{msg}</p>}
      </CardContent>
    </Card>
  );
}
