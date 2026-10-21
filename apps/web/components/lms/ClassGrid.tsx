"use client";

import * as React from "react";
import Link from "next/link";
import type { ClassOverviewDto, Serialized } from "@sms/types";
import { CLASS_STREAM_LABELS, SUBJECT_STAGE_LABELS } from "@sms/types";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

type Row = Serialized<ClassOverviewDto>;

/**
 * The class list, as something you can manage a school by.
 *
 * It used to render a name and the class's raw UUID. A UUID answers no question a
 * head of school has: not who is responsible for the room, not how many children
 * are in it, not whether it is over capacity or has no form teacher. Those are the
 * facts here, and all of them arrive from grouped queries — the page costs the same
 * whether the school has six classes or sixty.
 *
 * Filtering is client-side ON PURPOSE: the whole (already bounded) set is present,
 * so filtering it locally is instant and cannot mislead by hiding rows the server
 * never sent. That reasoning stops holding the moment this list is capped — at
 * which point it needs the server-search treatment the people pickers use.
 */
const STREAM_LABEL: Record<string, string> = CLASS_STREAM_LABELS;
const STAGE_LABEL: Record<string, string> = SUBJECT_STAGE_LABELS;

/**
 * WHAT AM I TO THIS CLASS?
 *
 * A teacher is attached to a class in two quite different ways and the card said
 * neither. Akinlabi Alex is the FORM TEACHER of SS1 Science A — he takes its
 * register, and it is his name against where those children were — and he also
 * teaches Mathematics to SS1 Science B and SS2 Art A, where he takes no register
 * at all. The card named the form teacher and listed who teaches what, so the
 * reader could work it out; nothing said it.
 *
 * Derived here rather than added to the DTO: `supervisorId` and `subjectTeachers`
 * are already on every row, so this is a reading of data the page has, not a
 * second server-side definition of who teaches what that could drift from the
 * first.
 */
function yourRole(c: Row, viewerId: string | undefined): { form: boolean; subjects: string[] } {
  if (!viewerId) return { form: false, subjects: [] };
  return {
    form: c.supervisorId === viewerId,
    subjects: c.subjectTeachers.filter((st) => st.teacherId === viewerId).map((st) => st.subjectName),
  };
}

export function ClassGrid({
  classes,
  canEnrol,
  canContent,
  viewerId,
}: {
  classes: Row[];
  canEnrol: boolean;
  /** lms.content.read — the Content page reads nothing for anyone without it. */
  canContent: boolean;
  viewerId?: string;
}) {
  const [q, setQ] = React.useState("");
  const [only, setOnly] = React.useState<"all" | "attention">("all");

  // A class nobody is accountable for, or one holding more children than it is
  // meant to. Both are fixable today, which is what makes them worth surfacing.
  const needsAttention = (c: Row) => !c.supervisorId || (c.capacity != null && c.students > c.capacity);

  const rows = React.useMemo(() => {
    const needle = q.trim().toLowerCase();
    return classes
      .filter((c) => (only === "attention" ? needsAttention(c) : true))
      .filter(
        (c) =>
          !needle ||
          c.name.toLowerCase().includes(needle) ||
          (c.code ?? "").toLowerCase().includes(needle) ||
          (c.supervisorName ?? "").toLowerCase().includes(needle) ||
          // Searching a teacher's name answers "what does Mr X take, and
          // where?" — the question the counts made impossible to ask.
          c.subjectTeachers.some(
            (st) => st.teacherName.toLowerCase().includes(needle) || st.subjectName.toLowerCase().includes(needle),
          ),
      )
      .sort((a, b) => (a.level ?? 999) - (b.level ?? 999) || a.name.localeCompare(b.name));
  }, [classes, q, only]);

  /**
   * Grouped by year and stream, because a school with six arms of three streams
   * is thirty cards that all look alike. The heading is derived from the
   * STRUCTURED fields — grouping on the name string would put "SS3 Science A"
   * and "SS3 Sci A" in different piles, which is the drift the fields exist to
   * end. Classes with no stage/stream fall into one honest "Other" group rather
   * than being hidden.
   */
  const groups = React.useMemo(() => {
    const by = new Map<string, { label: string; order: number; items: Row[] }>();
    for (const c of rows) {
      const prefix = c.stage === "SENIOR_SECONDARY" ? "SS" : c.stage === "JUNIOR_SECONDARY" ? "JSS" : null;
      const label =
        prefix && c.level != null
          ? `${prefix}${c.level}${c.stream && c.stream !== "GENERAL" ? ` ${STREAM_LABEL[c.stream] ?? c.stream}` : ""}`
          : c.stage && c.level != null
            ? `${STAGE_LABEL[c.stage] ?? c.stage} ${c.level}`
            : "Other";
      const key = label;
      const g = by.get(key) ?? { label, order: c.level ?? 999, items: [] };
      g.items.push(c);
      by.set(key, g);
    }
    return [...by.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
  }, [rows]);

  const attention = classes.filter(needsAttention).length;
  const roll = classes.reduce((sum, c) => sum + c.students, 0);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground tabular-nums">
          {classes.length} class{classes.length === 1 ? "" : "es"} · {roll} pupil{roll === 1 ? "" : "s"} enrolled
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Filter by class, code or form teacher…"
            className="h-9 w-64"
            aria-label="Filter classes"
          />
          <div className="flex items-center gap-1 rounded-md border p-1">
            <Button size="sm" variant={only === "all" ? "default" : "ghost"} onClick={() => setOnly("all")}>
              All
            </Button>
            <Button
              size="sm"
              variant={only === "attention" ? "default" : "ghost"}
              onClick={() => setOnly("attention")}
              disabled={attention === 0}
            >
              Needs attention{attention > 0 ? ` (${attention})` : ""}
            </Button>
          </div>
        </div>
      </div>

      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {only === "attention" ? "Every class has a form teacher and is within capacity." : `No class matches “${q.trim()}”.`}
        </p>
      ) : (
        <div className="space-y-6">
          {groups.map((g) => (
            <section key={g.label} className="space-y-3">
              <div className="flex items-baseline gap-2">
                <h3 className="text-sm font-semibold">{g.label}</h3>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {g.items.length} class{g.items.length === 1 ? "" : "es"} ·{" "}
                  {g.items.reduce((n, c) => n + c.students, 0)} pupils
                </span>
              </div>
              <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {g.items.map((c) => {
            const over = c.capacity != null && c.students > c.capacity;
            const full = c.capacity != null && !over && c.students >= c.capacity;
            return (
              <Card key={c.id} className="flex flex-col">
                <CardContent className="flex flex-1 flex-col gap-3 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      {/* The name IS the way in. Reaching a roster through a
                          small "Roster" button is a step people do not find;
                          clicking the class is what everyone tries first. */}
                      <p className="font-semibold">
                        {canEnrol ? (
                          <Link href={`/classes/${c.id}/roster`} className="hover:underline">
                            {c.name}
                          </Link>
                        ) : (
                          <Link href={`/classes/${c.id}/info`} className="hover:underline">
                            {c.name}
                          </Link>
                        )}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {c.code ? <span className="font-mono">{c.code}</span> : null}
                        {c.code && c.level != null ? " · " : null}
                        {c.level != null ? `Level ${c.level}` : null}
                      </p>
                    </div>
                    {/* The roll is the headline number — it is what everything else
                        on this card is in service of. */}
                    <div className="text-right">
                      <p className={`text-2xl font-semibold tabular-nums ${over ? "text-destructive" : ""}`}>{c.students}</p>
                      <p className="text-xs text-muted-foreground tabular-nums">
                        {c.capacity != null ? `of ${c.capacity}` : "pupils"}
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    {/* THE BASE ROOM, beside the person — the two facts somebody
                        looking up a class actually wants: who is responsible for
                        it and where it is. */}
                    {c.homeRoomName && (
                      <span className="text-muted-foreground">Room: {c.homeRoomName} · </span>
                    )}
                    {/* THE READER'S OWN STANDING, first and in their own terms.
                        "Form teacher" is the class whose register is yours;
                        a subject is a class you teach and do not mark. */}
                    {(() => {
                      const mine = yourRole(c, viewerId);
                      if (!mine.form && mine.subjects.length === 0) return null;
                      return (
                        <Badge variant={mine.form ? "default" : "outline"}>
                          {mine.form
                            ? `Your class${mine.subjects.length ? ` · you teach ${mine.subjects.join(", ")}` : ""}`
                            : `You teach ${mine.subjects.join(", ")}`}
                        </Badge>
                      );
                    })()}
                    {c.supervisorName ? (
                      <span className="text-muted-foreground">Form teacher: {c.supervisorName}</span>
                    ) : (
                      // Not decoration: a class with no named form teacher is a class
                      // whose register nobody is responsible for taking.
                      <Badge variant="destructive">No form teacher</Badge>
                    )}
                    {over && <Badge variant="destructive">Over capacity</Badge>}
                    {full && <Badge variant="outline">Full</Badge>}
                  </div>

                  {/* WHO TEACHES WHAT. The card used to carry only counts, so
                      "who takes this class for Physics?" meant opening each
                      class in turn. These arrive with the list — one query for
                      the page, not one per class. */}
                  {c.subjectTeachers.length === 0 ? (
                    <p className="text-xs text-muted-foreground">No subjects assigned yet.</p>
                  ) : (
                    <dl className="space-y-0.5 text-xs">
                      {c.subjectTeachers.map((st) => (
                        <div key={st.subjectId} className="flex justify-between gap-3">
                          <dt className="truncate">{st.subjectName}</dt>
                          <dd className="shrink-0 text-muted-foreground">{st.teacherName}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {c.teachers} class teacher{c.teachers === 1 ? "" : "s"} · {c.subjects} subject{c.subjects === 1 ? "" : "s"}
                  </p>

                  <div className="mt-auto flex flex-wrap gap-2 pt-1">
                    <Link href={`/classes/${c.id}/info`} className={buttonVariants({ size: "sm", variant: "outline" })}>
                      Info
                    </Link>
                    {canEnrol && (
                      <Link href={`/classes/${c.id}/roster`} className={buttonVariants({ size: "sm", variant: "outline" })}>
                        Roster
                      </Link>
                    )}
                    {canContent && (
                      <Link href={`/classes/${c.id}/content`} className={buttonVariants({ size: "sm", variant: "outline" })}>
                        Content
                      </Link>
                    )}
                  </div>
                </CardContent>
              </Card>
            );
          })}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
