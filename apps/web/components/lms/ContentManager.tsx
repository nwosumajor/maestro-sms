"use client";

// =============================================================================
// ContentManager — author + browse + approve LMS learning content (client)
// =============================================================================
// Display/UX only: the API is authoritative for every permission, relationship
// (teacher-of-class / enrolled), approval transition and quiz answer-key
// redaction. Authors create DRAFTs and submit them into the head teacher →
// principal chain, decided on /content/approvals; everyone opens an item to
// the detail screen to read/take/post. Posts go through the same-origin BFF.
// =============================================================================

import type {
  LessonBlock,
  LmsContentDto,
  LmsContentType,
  LmsModuleDto,
  QuizQuestionDto,
  Serialized,
} from "@sms/types";
import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { LessonBlockEditor } from "./LessonBlockEditor";
import { ContentItemTools } from "./ContentReuse";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { interpretApiError } from "@/lib/api-error";
import { DeliveryEditor, DeliveryFields, NO_DELIVERY, deliveryBody, type Delivery } from "./DeliveryFields";
import { QuestionBankPanel } from "./QuestionBankPanel";
import { useFormat } from "@/components/shell/RegionProvider";

type Content = Serialized<LmsContentDto>;

const STATUS_VARIANT: Record<string, "default" | "secondary" | "outline" | "destructive"> = {
  PUBLISHED: "default",
  PENDING_APPROVAL: "secondary",
  DRAFT: "outline",
  REVISION_REQUESTED: "destructive",
  REJECTED: "destructive",
};

const TYPE_LABEL: Record<LmsContentType, string> = {
  MATERIAL: "Material (PDF)",
  LESSON: "Lesson",
  VIDEO: "Video",
  ASSIGNMENT: "Assignment",
  QUIZ: "Quiz",
  FORUM_THREAD: "Forum thread",
};

async function send(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ ok: boolean; error: string | null }> {
  const res = await fetch(`/api/sms${path}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.ok) return { ok: true, error: null };
  const text = await res.text();
  let error = interpretApiError(res.status);
  try {
    const j = JSON.parse(text) as { message?: string | string[] };
    if (j.message) error = Array.isArray(j.message) ? j.message.join(", ") : j.message;
  } catch {
    /* keep generic */
  }
  return { ok: false, error };
}
const post = (path: string, body?: unknown) => send("POST", path, body);

export function ContentManager({
  classId,
  initial,
  canAuthor,
  canReview,
  termId = null,
}: {
  classId: string;
  initial: Content[];
  canAuthor: boolean;
  canReview: boolean;
  /** The current term, for the scheme-of-work picker. Null between terms, when
   *  there is no plan to file against. */
  termId?: string | null;
}) {
  const router = useRouter();
  const [msg, setMsg] = React.useState<string | null>(null);

  const [modules, setModules] = React.useState<Serialized<LmsModuleDto>[]>([]);
  const loadModules = React.useCallback(async () => {
    const res = await fetch(`/api/sms/classes/${classId}/modules`);
    if (res.ok) setModules((await res.json()) as Serialized<LmsModuleDto>[]);
  }, [classId]);
  React.useEffect(() => { void loadModules(); }, [loadModules]);

  // The class's offered subjects, so a teacher tags what they publish. This is
  // the field that decides WHO can open it: a pupil sees content for subjects
  // they offer, plus anything left untagged.
  const [subjects, setSubjects] = React.useState<Array<{ subjectId: string; subjectName: string }>>([]);
  React.useEffect(() => {
    let live = true;
    void (async () => {
      const res = await fetch(`/api/sms/classes/${classId}/subjects`);
      if (!res.ok || !live) return;
      const rows = (await res.json()) as Array<{ subjectId: string; subjectName: string }>;
      // De-duplicated: a subject taught by two teachers is still one subject.
      const seen = new Map<string, string>();
      for (const r of rows) if (!seen.has(r.subjectId)) seen.set(r.subjectId, r.subjectName);
      setSubjects([...seen].map(([subjectId, subjectName]) => ({ subjectId, subjectName })));
    })();
    return () => { live = false; };
  }, [classId]);

  // One action at a time: a double click on Submit sent it twice, and the
  // second came back as an error after the first had succeeded.
  const [busy, setBusy] = React.useState(false);
  const act = async (label: string, fn: () => Promise<{ ok: boolean; error: string | null }>) => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await fn();
      setMsg(r.ok ? label : r.error);
      if (r.ok) router.refresh();
    } finally {
      setBusy(false);
    }
  };

  // Group content into its modules (ordered), then a "General" bucket for the rest.
  const byModule = new Map<string, Content[]>();
  for (const c of initial) {
    const k = c.moduleId ?? "__general__";
    if (!byModule.has(k)) byModule.set(k, []);
    byModule.get(k)!.push(c);
  }
  // Inside a module, the ORDER it unlocks in — position, then creation.
  const inOrder = (xs: Content[]) =>
    [...xs].sort((a, b) => a.moduleOrder - b.moduleOrder || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const groups: { id: string | null; title: string; sequential: boolean; items: Content[] }[] = [
    ...modules.map((m) => ({ id: m.id, title: m.title, sequential: m.sequential, items: inOrder(byModule.get(m.id) ?? []) })),
    { id: null, title: "General", sequential: false, items: byModule.get("__general__") ?? [] },
  ];
  const move = (moduleId: string, items: Content[], from: number, to: number) => {
    const ids = items.map((c) => c.id);
    const [x] = ids.splice(from, 1);
    ids.splice(to, 0, x);
    return act("Order saved.", () => send("PUT", `/modules/${moduleId}/order`, { contentIds: ids }));
  };
  const { dateTime } = useFormat();

  return (
    <div className="space-y-6">
      {canAuthor && (
        <CreateForm
          classId={classId}
          subjects={subjects}
          termId={termId}
          onDone={() => {
            setMsg("Draft created.");
            router.refresh();
          }}
          onError={setMsg}
        />
      )}

      {canAuthor && (
        <ModuleBar
          classId={classId}
          modules={modules}
          onChange={() => { void loadModules(); router.refresh(); }}
          setMsg={setMsg}
        />
      )}

      {initial.length === 0 ? (
        <p className="text-sm text-muted-foreground">No content yet.</p>
      ) : (
        <div className="space-y-6">
          {groups
            .filter((g) => g.items.length > 0 || (canAuthor && g.id !== null))
            .map((g) => (
              <div key={g.id ?? "general"} className="space-y-3">
                <div className="flex items-center gap-2.5 border-b border-border pb-2">
                  <h3 className="eyebrow text-foreground/80">{g.title}</h3>
                  {g.sequential && <Badge variant="outline">opens in order</Badge>}
                  <span className="tnum ml-auto text-xs text-muted-foreground">{g.items.length}</span>
                </div>
                {g.items.length === 0 ? (
                  <p className="text-xs text-muted-foreground">No content in this module yet.</p>
                ) : (
                  g.items.map((c, idx) => (
                    <Card key={c.id} className={c.locked ? "opacity-70" : undefined}>
                      <CardHeader className="flex flex-row items-start justify-between gap-3 space-y-0">
                        <div>
                          <CardTitle className="text-base">
                            {c.locked ? (
                              <span>🔒 {c.title}</span>
                            ) : (
                              <Link href={`/content/${c.id}`} className="hover:underline">
                                {c.title}
                              </Link>
                            )}
                          </CardTitle>
                          <CardDescription>
                            {TYPE_LABEL[c.type]}
                            {awaitsVideo(c) && " · video not uploaded yet"} · by {c.authorName}
                            {c.dueAt && ` · due ${dateTime(c.dueAt)}`}
                            {canAuthor && c.publishAt && new Date(c.publishAt) > new Date() && ` · released ${dateTime(c.publishAt)}`}
                            {canAuthor && c.audienceStudentIds.length > 0 &&
                              ` · set for ${c.audienceStudentIds.length} pupil${c.audienceStudentIds.length === 1 ? "" : "s"}`}
                          </CardDescription>
                          {c.locked && <p className="mt-1 text-xs text-muted-foreground">{c.locked}</p>}
                        </div>
                        <Badge variant={STATUS_VARIANT[c.status] ?? "outline"}>
                          {c.status.replace(/_/g, " ").toLowerCase()}
                        </Badge>
                      </CardHeader>
                      <CardContent className="flex flex-wrap items-center gap-2">
                        {!c.locked && (
                          <Link href={`/content/${c.id}`} className={buttonVariants({ size: "sm", variant: "outline" })}>
                            Open
                          </Link>
                        )}
                        {canAuthor && g.id && g.items.length > 1 && (
                          <span className="inline-flex gap-1">
                            <Button size="sm" variant="ghost" aria-label="Move earlier" disabled={busy || idx === 0} onClick={() => move(g.id!, g.items, idx, idx - 1)}>
                              ↑
                            </Button>
                            <Button size="sm" variant="ghost" aria-label="Move later" disabled={busy || idx === g.items.length - 1} onClick={() => move(g.id!, g.items, idx, idx + 1)}>
                              ↓
                            </Button>
                          </span>
                        )}

                        {/* An uploaded-video item with no file yet cannot go for
                            approval (the server refuses it) — so offer the step
                            that comes first instead of a button that fails. */}
                        {canAuthor && (c.status === "DRAFT" || c.status === "REVISION_REQUESTED") && awaitsVideo(c) && (
                          <Link href={`/content/${c.id}`} className={buttonVariants({ size: "sm" })}>
                            Upload the video
                          </Link>
                        )}
                        {canAuthor && (c.status === "DRAFT" || c.status === "REVISION_REQUESTED") && !awaitsVideo(c) && (
                          <Button
                            size="sm"
                            disabled={busy}
                            onClick={() => act("Submitted — it goes to the head teacher, then the principal.", () => post(`/content/${c.id}/submit`))}
                          >
                            Submit for approval
                          </Button>
                        )}

                        {/* Decided on the approvals queue, which knows which of the
                            two stages each item waits at and whether that stage is
                            the reader's. A second set of buttons here offered both
                            approvers Approve on every row and said "Published." after
                            the head teacher's stage, which publishes nothing. */}
                        {canReview && c.status === "PENDING_APPROVAL" && (
                          <Link href="/content/approvals" className={buttonVariants({ size: "sm" })}>
                            Review in approvals →
                          </Link>
                        )}

                        {canAuthor && modules.length > 0 && (
                          <select
                            aria-label="Module"
                            className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                            value={c.moduleId ?? ""}
                            onChange={(e) => act("Moved.", () => send("PUT", `/content/${c.id}/module`, { moduleId: e.target.value || null }))}
                          >
                            <option value="">General</option>
                            {modules.map((m) => (
                              <option key={m.id} value={m.id}>{m.title}</option>
                            ))}
                          </select>
                        )}

                        {canAuthor && (
                          <ContentItemTools
                            contentId={c.id}
                            editable={c.status === "DRAFT" || c.status === "REVISION_REQUESTED"}
                            onChanged={() => router.refresh()}
                          />
                        )}
                        {canAuthor && (
                          <DeliveryEditor
                            contentId={c.id}
                            classId={classId}
                            publishAt={c.publishAt}
                            audienceStudentIds={c.audienceStudentIds}
                            onSaved={() => {
                              setMsg("Saved.");
                              router.refresh();
                            }}
                          />
                        )}
                      </CardContent>
                    </Card>
                  ))
                )}
              </div>
            ))}
        </div>
      )}

      {msg && <p className="text-sm text-muted-foreground">{msg}</p>}
    </div>
  );
}

// --- module bar -------------------------------------------------------------
function ModuleBar({
  classId,
  modules,
  onChange,
  setMsg,
}: {
  classId: string;
  modules: Serialized<LmsModuleDto>[];
  onChange: () => void;
  setMsg: (m: string) => void;
}) {
  const [title, setTitle] = React.useState("");
  const [sequential, setSequential] = React.useState(false);
  const [pass, setPass] = React.useState("");
  const create = async () => {
    if (!title.trim()) return;
    const r = await send("POST", `/classes/${classId}/modules`, {
      title: title.trim(),
      sequential,
      passPercent: sequential && pass ? Number(pass) : null,
    });
    if (r.ok) { setTitle(""); setSequential(false); setPass(""); onChange(); } else setMsg(r.error ?? "Failed.");
  };
  const setOrdered = async (m: Serialized<LmsModuleDto>, on: boolean, passPercent: number | null) => {
    const r = await send("PUT", `/modules/${m.id}`, { sequential: on, passPercent: on ? passPercent : null });
    if (r.ok) onChange(); else setMsg(r.error ?? "Failed.");
  };
  const del = async (id: string) => {
    const r = await send("DELETE", `/modules/${id}`);
    if (r.ok) onChange(); else setMsg(r.error ?? "Failed.");
  };
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Modules</CardTitle>
        <CardDescription>
          Group content into an ordered learning path. Tick &ldquo;opens in order&rdquo; and each pupil can open an item
          only once they have finished the one before — a quiz by attempting it (at the pass mark, if you set one), an
          assignment by handing it in, anything else by marking it done. Deleting a module keeps its content (moved to
          General).
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap gap-2">
          {modules.length === 0 && <span className="text-xs text-muted-foreground">No modules yet.</span>}
          {modules.map((m) => (
            <span key={m.id} className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/40 px-3 py-1 text-xs">
              {m.title}
              <label className="ml-1 inline-flex items-center gap-1 text-muted-foreground">
                <input
                  type="checkbox"
                  aria-label={`${m.title} opens in order`}
                  checked={m.sequential}
                  onChange={(e) => setOrdered(m, e.target.checked, m.passPercent)}
                />
                in order
              </label>
              {m.sequential && (
                <input
                  aria-label={`${m.title} pass mark percent`}
                  type="number"
                  min={0}
                  max={100}
                  placeholder="pass %"
                  defaultValue={m.passPercent ?? ""}
                  className="h-6 w-16 rounded border border-input bg-background px-1"
                  onBlur={(e) => {
                    const v = e.target.value === "" ? null : Number(e.target.value);
                    if (v !== m.passPercent) void setOrdered(m, true, v);
                  }}
                />
              )}
              <button
                type="button"
                aria-label={`Delete ${m.title}`}
                className="text-sm leading-none text-muted-foreground hover:text-destructive"
                onClick={() => del(m.id)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
        <div className="flex items-end gap-2">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="New module title…" className="max-w-xs" />
          <label className="flex items-center gap-2 pb-2 text-sm">
            <input type="checkbox" checked={sequential} onChange={(e) => setSequential(e.target.checked)} />
            Opens in order
          </label>
          {sequential && (
            <Input type="number" min={0} max={100} value={pass} onChange={(e) => setPass(e.target.value)} placeholder="Quiz pass %" className="w-28" />
          )}
          <Button size="sm" disabled={!title.trim()} onClick={create}>Add module</Button>
        </div>
      </CardContent>
    </Card>
  );
}

// --- create form ------------------------------------------------------------
function CreateForm({
  classId,
  subjects,
  termId,
  onDone,
  onError,
}: {
  classId: string;
  subjects: Array<{ subjectId: string; subjectName: string }>;
  /** A syllabus is one (class, subject, term); with no current term there is no
   *  plan to attach to and the picker stays hidden. */
  termId: string | null;
  onDone: () => void;
  onError: (m: string) => void;
}) {
  const [type, setType] = React.useState<LmsContentType>("LESSON");
  const [title, setTitle] = React.useState("");
  const [blocks, setBlocks] = React.useState<LessonBlock[]>([]);
  const [intro, setIntro] = React.useState("");
  const [description, setDescription] = React.useState("");
  const [questions, setQuestions] = React.useState<QuizQuestionDto[]>([]);
  const [videoProvider, setVideoProvider] = React.useState<"YOUTUBE" | "VIMEO" | "UPLOAD">("YOUTUBE");
  const [videoUrl, setVideoUrl] = React.useState("");
  const [instructions, setInstructions] = React.useState("");
  const [dueAt, setDueAt] = React.useState("");
  const [points, setPoints] = React.useState("");
  const [allowLate, setAllowLate] = React.useState(false);
  const [allowFile, setAllowFile] = React.useState(true);
  // "SCHOOL" = the school's own rule (shown below), "NONE" = no penalty for
  // this one, "CUSTOM" = this assignment's own percent-per-day and cap.
  const [penaltyMode, setPenaltyMode] = React.useState<"SCHOOL" | "NONE" | "CUSTOM">("SCHOOL");
  const [penaltyPerDay, setPenaltyPerDay] = React.useState("10");
  const [penaltyMax, setPenaltyMax] = React.useState("50");
  const [schoolRule, setSchoolRule] = React.useState<{ percentPerDay: number | null; maxPercent: number | null } | null>(null);
  // Only an assignment has a late rule to show, so only then is it asked for.
  React.useEffect(() => {
    if (type !== "ASSIGNMENT" || schoolRule !== null) return;
    void (async () => {
      const res = await fetch("/api/sms/lms/late-policy");
      if (res.ok) setSchoolRule(await res.json());
    })();
  }, [type, schoolRule]);
  const [shuffleOptions, setShuffleOptions] = React.useState(false);
  const [shuffleQuestions, setShuffleQuestions] = React.useState(false);
  const [delivery, setDelivery] = React.useState<Delivery>(NO_DELIVERY);
  const [quizOpensAt, setQuizOpensAt] = React.useState("");
  const [quizClosesAt, setQuizClosesAt] = React.useState("");
  const [quizMaxAttempts, setQuizMaxAttempts] = React.useState("1");
  const [quizTimeLimit, setQuizTimeLimit] = React.useState("");
  const [quizScoring, setQuizScoring] = React.useState<"BEST" | "LATEST">("BEST");
  const [quizDrawCount, setQuizDrawCount] = React.useState("");
  // "" = deliberately untagged: general class material every pupil should get.
  const [subjectId, setSubjectId] = React.useState("");
  // THE WEEK OF THE SCHEME OF WORK this belongs to.
  //
  // `createContent` has always accepted a `syllabusItemId` and no screen ever
  // sent one, so a lesson could not be filed against its plan from the product
  // at all — and the link is what the plan's "taught" marks and the coverage
  // view are built on.
  const [syllabusItemId, setSyllabusItemId] = React.useState("");
  const [weeks, setWeeks] = React.useState<Array<{ id: string; week: number; topic: string }>>([]);
  React.useEffect(() => {
    // The plan hangs off the SUBJECT, so it is only askable once one is chosen.
    // Clearing the subject clears the week with it — a week from the old
    // subject's plan would be refused by the server anyway, and offering it is
    // how somebody meets that refusal.
    setSyllabusItemId("");
    if (!subjectId || !termId) {
      setWeeks([]);
      return;
    }
    let live = true;
    void (async () => {
      const q = new URLSearchParams({ classId, subjectId, termId });
      const res = await fetch(`/api/sms/syllabus?${q}`);
      if (!live) return;
      if (!res.ok) {
        setWeeks([]);
        return;
      }
      const j = (await res.json()) as { items?: Array<{ id: string; week: number; topic: string }> } | null;
      setWeeks(j?.items ?? []);
    })();
    return () => {
      live = false;
    };
  }, [classId, subjectId, termId]);
  const sel = "h-9 rounded-md border border-input bg-background px-3 text-sm";

  const reset = () => {
    setTitle("");
    setBlocks([]);
    setIntro("");
    setDescription("");
    setQuestions([]);
    setVideoUrl("");
    setInstructions("");
    setDueAt("");
    setPoints("");
    setAllowLate(false);
    setAllowFile(true);
    setPenaltyMode("SCHOOL");
    setShuffleOptions(false);
    setShuffleQuestions(false);
    setDelivery(NO_DELIVERY);
    setSubjectId("");
    setQuizOpensAt("");
    setQuizClosesAt("");
    setQuizMaxAttempts("1");
    setQuizTimeLimit("");
    setQuizScoring("BEST");
    setQuizDrawCount("");
  };

  const body = (): Record<string, unknown> | null => {
    switch (type) {
      case "MATERIAL":
        return { kind: "MATERIAL", description: description || undefined };
      case "LESSON":
        return blocks.length ? { kind: "LESSON", blocks } : null;
      case "FORUM_THREAD":
        return { kind: "FORUM_THREAD", intro };
      case "VIDEO":
        // An uploaded video carries no link: the MP4 is attached on the item
        // after saving, like a material's PDF.
        if (videoProvider === "UPLOAD") return { kind: "VIDEO", provider: "UPLOAD", description: description || undefined };
        if (!videoUrl.trim()) return null;
        return { kind: "VIDEO", provider: videoProvider, url: videoUrl.trim(), description: description || undefined };
      case "ASSIGNMENT":
        if (!instructions.trim()) return null;
        return {
          kind: "ASSIGNMENT",
          instructions: instructions.trim(),
          dueAt: dueAt ? new Date(dueAt).toISOString() : undefined,
          points: points ? Number(points) : undefined,
          allowLate,
          allowFile,
          // Absent = the school's rule; an explicit {0,0} = none for this one.
          ...(allowLate && penaltyMode === "NONE" ? { latePenalty: { percentPerDay: 0, maxPercent: 0 } } : {}),
          ...(allowLate && penaltyMode === "CUSTOM"
            ? { latePenalty: { percentPerDay: Number(penaltyPerDay) || 0, maxPercent: Number(penaltyMax) || 0 } }
            : {}),
        };
      case "QUIZ":
        if (questions.length === 0) return null;
        return {
          kind: "QUIZ",
          quiz: {
            questions,
            opensAt: quizOpensAt ? new Date(quizOpensAt).toISOString() : undefined,
            closesAt: quizClosesAt ? new Date(quizClosesAt).toISOString() : undefined,
            maxAttempts: quizMaxAttempts ? Number(quizMaxAttempts) : undefined,
            timeLimitMinutes: quizTimeLimit ? Number(quizTimeLimit) : undefined,
            drawCount: quizDrawCount ? Number(quizDrawCount) : undefined,
            scoring: quizScoring,
            shuffleOptions,
            shuffleQuestions,
          },
        };
      default:
        return null;
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const b = body();
    if (!title.trim()) return onError("Title is required.");
    if (!b)
      return onError(
        type === "VIDEO"
          ? "Paste a YouTube or Vimeo link."
          : type === "ASSIGNMENT"
            ? "Add assignment instructions."
            : "Add at least one quiz question.",
      );
    const res = await post(`/classes/${classId}/content`, {
      type,
      title: title.trim(),
      body: b,
      // Sent as null, not omitted, so "everyone in the class" is an explicit
      // choice rather than a field the form forgot.
      subjectId: subjectId || null,
      // Null, not omitted, for the same reason as the subject: "not part of the
      // scheme of work" is a choice a teacher makes, not a field the form lost.
      syllabusItemId: syllabusItemId || null,
      ...deliveryBody(delivery),
    });
    if (res.ok) {
      reset();
      onDone();
    } else {
      onError(res.error ?? "Failed.");
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Create content</CardTitle>
        <CardDescription>
          Saved as a draft. Submit it for approval — the head teacher, then the
          principal — before pupils can see it.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} className="space-y-4">
          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1.5">
              <Label htmlFor="ct-type">Type</Label>
              <select
                id="ct-type"
                aria-label="Content type"
                value={type}
                onChange={(e) => setType(e.target.value as LmsContentType)}
                className={sel}
              >
                {(Object.keys(TYPE_LABEL) as LmsContentType[]).map((t) => (
                  <option key={t} value={t}>
                    {TYPE_LABEL[t]}
                  </option>
                ))}
              </select>
            </div>
            <div className="grow space-y-1.5">
              <Label htmlFor="ct-title">Title</Label>
              <Input
                id="ct-title"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Photosynthesis"
                required
              />
            </div>
          </div>

          {/* WHO gets this. Named "Subject" because that is what a teacher
              thinks in, with the access consequence spelled out underneath —
              the choice is invisible in its effect otherwise, and a teacher
              would find out only when the wrong pupils opened it. */}
          {subjects.length > 0 && (
            <div className="space-y-1.5">
              <Label htmlFor="ct-subject">Subject</Label>
              <select
                id="ct-subject"
                value={subjectId}
                onChange={(e) => setSubjectId(e.target.value)}
                className={`${sel} w-full sm:w-72`}
              >
                <option value="">Everyone in the class</option>
                {subjects.map((s) => (
                  <option key={s.subjectId} value={s.subjectId}>
                    Only pupils offering {s.subjectName}
                  </option>
                ))}
              </select>
              <p className="text-xs text-muted-foreground">
                {subjectId
                  ? "Only pupils offering this subject will see it — useful for an elective. Pupils who do not take it cannot open it, even with a direct link."
                  : "Every pupil in the class will see this once approved. This is the right choice for a streamed class where everyone takes the subject."}
              </p>
            </div>
          )}

          {/* THE WEEK OF THE SCHEME OF WORK.
              Offered only once a subject is chosen, because a syllabus is one
              (class, subject, term) — and only when that subject actually has a
              plan for this term, so the control never appears empty. */}
          {subjectId !== "" && weeks.length > 0 && (
            <div className="space-y-1.5">
              <Label htmlFor="ct-week">Scheme of work</Label>
              <select
                id="ct-week"
                value={syllabusItemId}
                onChange={(e) => setSyllabusItemId(e.target.value)}
                className={`${sel} w-full sm:w-96`}
              >
                <option value="">Not part of the scheme of work</option>
                {weeks.map((w) => (
                  <option key={w.id} value={w.id}>
                    Week {w.week} — {w.topic}
                  </option>
                ))}
              </select>
              <p className="text-xs text-muted-foreground">
                Filing it against a week is what lets the plan show which topics have material and which
                do not. It changes nothing about who can open it.
              </p>
            </div>
          )}

          {type === "LESSON" && (
            <div className="space-y-1.5">
              <Label>Lesson body</Label>
              <LessonBlockEditor blocks={blocks} onChange={setBlocks} />
            </div>
          )}

          {type === "FORUM_THREAD" && (
            <div className="space-y-1.5">
              <Label htmlFor="ct-intro">Opening message</Label>
              <Textarea
                id="ct-intro"
                value={intro}
                onChange={(e) => setIntro(e.target.value)}
                rows={4}
                placeholder="Start the discussion…"
              />
            </div>
          )}

          {type === "MATERIAL" && (
            <div className="space-y-1.5">
              <Label htmlFor="ct-desc">Description</Label>
              <Textarea
                id="ct-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                rows={3}
                placeholder="Describe the file. You can attach the PDF after saving."
              />
            </div>
          )}

          {type === "VIDEO" && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-end gap-2">
                <div className="space-y-1.5">
                  <Label htmlFor="ct-vprov">Source</Label>
                  <select
                    id="ct-vprov"
                    aria-label="Video source"
                    value={videoProvider}
                    onChange={(e) => setVideoProvider(e.target.value as "YOUTUBE" | "VIMEO" | "UPLOAD")}
                    className={sel}
                  >
                    <option value="YOUTUBE">YouTube</option>
                    <option value="VIMEO">Vimeo</option>
                    <option value="UPLOAD">Upload an MP4</option>
                  </select>
                </div>
                {videoProvider === "UPLOAD" ? (
                  <p className="grow text-xs text-muted-foreground">
                    Save it, then open the item to upload the MP4 (up to 1.5 GB — record at 720p). It goes to the head
                    teacher and principal for approval like any lesson; pupils can watch it once it is published.
                  </p>
                ) : (
                  <div className="grow space-y-1.5">
                    <Label htmlFor="ct-vurl">Video link</Label>
                    <Input
                      id="ct-vurl"
                      value={videoUrl}
                      onChange={(e) => setVideoUrl(e.target.value)}
                      placeholder="Paste the YouTube or Vimeo link…"
                    />
                  </div>
                )}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ct-vdesc">Description (optional)</Label>
                <Textarea
                  id="ct-vdesc"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  rows={2}
                  placeholder="What should students watch for?"
                />
              </div>
            </div>
          )}

          {type === "ASSIGNMENT" && (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="ct-instr">Instructions</Label>
                <Textarea
                  id="ct-instr"
                  value={instructions}
                  onChange={(e) => setInstructions(e.target.value)}
                  rows={5}
                  placeholder="What should students do and submit?"
                />
              </div>
              <div className="flex flex-wrap items-end gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="ct-due">Due</Label>
                  {/* A DATE AND A TIME. This was a date only, stored as
                      midnight UTC at the START of that day — so work handed in
                      on the due day was late, and now that "allow late" is
                      enforced it would be refused. Picking a day fills in the
                      end of it. */}
                  <Input
                    id="ct-due"
                    type="datetime-local"
                    className="w-56"
                    value={dueAt}
                    onChange={(e) => {
                      const v = e.target.value;
                      setDueAt(v && !dueAt && v.endsWith("T00:00") ? v.replace(/T00:00$/, "T23:59") : v);
                    }}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ct-points">Marks</Label>
                  <Input id="ct-points" type="number" min={1} className="w-24" value={points} onChange={(e) => setPoints(e.target.value)} placeholder="100" />
                </div>
                <label className="flex items-center gap-2 pb-2 text-sm">
                  <input type="checkbox" checked={allowLate} onChange={(e) => setAllowLate(e.target.checked)} />
                  Allow late submissions
                </label>
                <label className="flex items-center gap-2 pb-2 text-sm">
                  <input type="checkbox" checked={allowFile} onChange={(e) => setAllowFile(e.target.checked)} />
                  Pupils may attach a file (photo or PDF)
                </label>
              </div>
              {!allowLate && dueAt && (
                <p className="text-xs text-muted-foreground">After the deadline this assignment will refuse new work.</p>
              )}
              {allowLate && (
                <div className="flex flex-wrap items-end gap-3 rounded-md border border-border/60 p-3">
                  <div className="space-y-1">
                    <Label className="text-xs">Late penalty</Label>
                    <select aria-label="Late penalty" className={sel} value={penaltyMode} onChange={(e) => setPenaltyMode(e.target.value as "SCHOOL" | "NONE" | "CUSTOM")}>
                      <option value="SCHOOL">
                        The school&rsquo;s rule
                        {schoolRule?.percentPerDay ? ` (${schoolRule.percentPerDay}% a day, up to ${schoolRule.maxPercent ?? 100}%)` : " (none set)"}
                      </option>
                      <option value="NONE">No penalty</option>
                      <option value="CUSTOM">Its own rule</option>
                    </select>
                  </div>
                  {penaltyMode === "CUSTOM" && (
                    <>
                      <div className="space-y-1">
                        <Label className="text-xs">% off per day late</Label>
                        <Input type="number" min={0} max={100} className="w-24" value={penaltyPerDay} onChange={(e) => setPenaltyPerDay(e.target.value)} />
                      </div>
                      <div className="space-y-1">
                        <Label className="text-xs">At most %</Label>
                        <Input type="number" min={0} max={100} className="w-24" value={penaltyMax} onChange={(e) => setPenaltyMax(e.target.value)} />
                      </div>
                    </>
                  )}
                  <p className="basis-full text-xs text-muted-foreground">
                    Each day late (counted up — a minute late is a day) takes this off the mark. The penalty is fixed when the
                    work is handed in, and you can waive it when marking.
                  </p>
                </div>
              )}
            </div>
          )}

          {type === "QUIZ" && (
            <>
              <div className="flex flex-wrap items-end gap-3 rounded-md border border-border/60 p-3">
                <div className="space-y-1">
                  <Label className="text-xs">Opens</Label>
                  <Input type="datetime-local" className="w-52" value={quizOpensAt} onChange={(e) => setQuizOpensAt(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Closes</Label>
                  <Input type="datetime-local" className="w-52" value={quizClosesAt} onChange={(e) => setQuizClosesAt(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Attempts</Label>
                  <Input type="number" min={1} className="w-20" value={quizMaxAttempts} onChange={(e) => setQuizMaxAttempts(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Time limit (min)</Label>
                  <Input type="number" min={1} className="w-28" value={quizTimeLimit} onChange={(e) => setQuizTimeLimit(e.target.value)} placeholder="none" />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Draw N</Label>
                  <Input type="number" min={1} className="w-20" value={quizDrawCount} onChange={(e) => setQuizDrawCount(e.target.value)} placeholder="all" />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Scoring</Label>
                  <select aria-label="Quiz scoring" className={sel} value={quizScoring} onChange={(e) => setQuizScoring(e.target.value as "BEST" | "LATEST")}>
                    <option value="BEST">Best attempt</option>
                    <option value="LATEST">Latest attempt</option>
                  </select>
                </div>
                <label className="flex items-center gap-2 pb-2 text-sm">
                  <input type="checkbox" checked={shuffleQuestions} onChange={(e) => setShuffleQuestions(e.target.checked)} />
                  Shuffle questions
                </label>
                <label className="flex items-center gap-2 pb-2 text-sm">
                  <input type="checkbox" checked={shuffleOptions} onChange={(e) => setShuffleOptions(e.target.checked)} />
                  Shuffle answer options
                </label>
                <p className="basis-full text-xs text-muted-foreground">
                  Each pupil gets their own order, the same every time they open it. Marking is unchanged — the right
                  answer is the same option whichever position it is shown in.
                </p>
              </div>
              <QuizBuilder questions={questions} setQuestions={setQuestions} weeks={weeks} subjects={subjects} />
            </>
          )}

          <DeliveryFields classId={classId} value={delivery} onChange={setDelivery} />

          <Button type="submit" size="sm">
            Create draft
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

// --- quiz builder -----------------------------------------------------------
function QuizBuilder({
  questions,
  setQuestions,
  weeks,
  subjects,
}: {
  questions: QuizQuestionDto[];
  setQuestions: React.Dispatch<React.SetStateAction<QuizQuestionDto[]>>;
  /** This class-subject-term's syllabus weeks: what a question can be tagged
   *  with, which is what topic mastery counts by. Empty = no plan to tag to. */
  weeks: Array<{ id: string; week: number; topic: string }>;
  subjects: Array<{ subjectId: string; subjectName: string }>;
}) {
  const topicByName = (name: string | null | undefined) =>
    name ? (weeks.find((w) => w.topic.trim().toLowerCase() === name.trim().toLowerCase())?.id ?? null) : null;
  const topicName = (id: string | null | undefined) => (id ? (weeks.find((w) => w.id === id)?.topic ?? null) : null);
  const sel = "h-9 rounded-md border border-input bg-background px-3 text-sm";

  const add = () =>
    setQuestions((qs) => [
      ...qs,
      {
        id:
          typeof crypto !== "undefined" && "randomUUID" in crypto
            ? crypto.randomUUID()
            : `q${Date.now()}_${qs.length}`,
        type: "MCQ",
        prompt: "",
        options: ["", ""],
        answer: "0",
        points: 1,
      },
    ]);

  const update = (id: string, patch: Partial<QuizQuestionDto>) =>
    setQuestions((qs) => qs.map((q) => (q.id === id ? { ...q, ...patch } : q)));

  const remove = (id: string) => setQuestions((qs) => qs.filter((q) => q.id !== id));

  return (
    <div className="space-y-3 rounded-md border border-border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Label>Questions</Label>
        <div className="flex flex-wrap gap-2">
          <QuestionBankPanel
            questions={questions}
            onImport={(qs) => setQuestions((cur) => [...cur, ...qs])}
            topicByName={topicByName}
            topicName={topicName}
            subjects={subjects}
          />
          <Button type="button" size="sm" variant="outline" onClick={add}>
            Add question
          </Button>
        </div>
      </div>

      {questions.length === 0 && (
        <p className="text-sm text-muted-foreground">No questions yet.</p>
      )}

      {questions.map((q, i) => (
        <div key={q.id} className="space-y-2 border-t border-border pt-3">
          <div className="flex flex-wrap items-end gap-2">
            <span className="text-sm font-medium">Q{i + 1}</span>
            <select
              aria-label="Question type"
              value={q.type}
              onChange={(e) => {
                const t = e.target.value as QuizQuestionDto["type"];
                update(q.id, {
                  type: t,
                  options: t === "MCQ" ? (q.options ?? ["", ""]) : undefined,
                  answer: t === "TF" ? "true" : t === "MCQ" ? "0" : "",
                });
              }}
              className={sel}
            >
              <option value="MCQ">Multiple choice</option>
              <option value="TF">True / false</option>
              <option value="SHORT">Short answer</option>
              <option value="ESSAY">Essay (marked by hand)</option>
            </select>
            {weeks.length > 0 && (
              <select
                aria-label="Topic"
                value={q.topicId ?? ""}
                onChange={(e) => update(q.id, { topicId: e.target.value || null })}
                className={sel}
              >
                <option value="">Topic: the quiz&rsquo;s own</option>
                {weeks.map((w) => (
                  <option key={w.id} value={w.id}>
                    Wk {w.week} — {w.topic}
                  </option>
                ))}
              </select>
            )}
            <Button type="button" size="sm" variant="ghost" onClick={() => remove(q.id)}>
              Remove
            </Button>
          </div>

          <Input
            value={q.prompt}
            onChange={(e) => update(q.id, { prompt: e.target.value })}
            placeholder="Question prompt"
          />

          {q.type === "MCQ" && (
            <div className="space-y-2">
              {(q.options ?? []).map((opt, oi) => (
                <div key={oi} className="flex items-center gap-2">
                  <input
                    type="radio"
                    name={`ans-${q.id}`}
                    checked={q.answer === String(oi)}
                    onChange={() => update(q.id, { answer: String(oi) })}
                    aria-label={`Mark option ${oi + 1} correct`}
                  />
                  <Input
                    value={opt}
                    onChange={(e) =>
                      update(q.id, {
                        options: (q.options ?? []).map((o, j) => (j === oi ? e.target.value : o)),
                      })
                    }
                    placeholder={`Option ${oi + 1}`}
                  />
                </div>
              ))}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => update(q.id, { options: [...(q.options ?? []), ""] })}
              >
                Add option
              </Button>
            </div>
          )}

          {q.type === "TF" && (
            <select
              aria-label="Correct answer"
              value={q.answer}
              onChange={(e) => update(q.id, { answer: e.target.value })}
              className={sel}
            >
              <option value="true">True</option>
              <option value="false">False</option>
            </select>
          )}

          {q.type === "SHORT" && (
            <Input
              value={q.answer}
              onChange={(e) => update(q.id, { answer: e.target.value })}
              placeholder="Exact expected answer"
            />
          )}

          {q.type === "ESSAY" && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted-foreground">Marks</span>
              <Input
                type="number"
                min={1}
                className="w-20"
                value={String(q.points ?? 1)}
                onChange={(e) => update(q.id, { points: Number(e.target.value) || 1 })}
              />
              <span className="text-xs text-muted-foreground">
                Students type a response; you mark it after they submit.
              </span>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

/** An uploaded-video item whose MP4 has not arrived yet — nothing to approve. */
function awaitsVideo(c: { body: unknown; fileReady: boolean }): boolean {
  const b = c.body as { kind?: string; provider?: string } | null;
  return b?.kind === "VIDEO" && b.provider === "UPLOAD" && !c.fileReady;
}
