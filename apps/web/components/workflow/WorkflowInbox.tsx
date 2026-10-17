"use client";

import * as React from "react";
import { WorkflowChain } from "./WorkflowChain";
import { WorkflowAttachments } from "./WorkflowAttachments";
import { readApiError } from "@/lib/api-error";
import { useRouter } from "next/navigation";
import {
  WORKFLOW_PERMISSIONS,
  WORKFLOW_TRANSITIONS,
  WORKFLOW_TYPES,
  WORKFLOW_TYPE_META,
  SPECIAL_REQUEST_CATEGORIES,
  canInitiateWorkflowType,
  type SpecialRequestCategory,
  type WorkflowApproverOptionDto,
  type WorkflowState,
  type WorkflowType,
  type WorkflowInboxItemDto,
  type Serialized,
} from "@sms/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

export type WorkflowDto = Serialized<WorkflowInboxItemDto>;

const STATE_VARIANT: Record<string, "default" | "secondary" | "destructive" | "outline"> = {
  DRAFT: "outline",
  PENDING_REVIEW: "default",
  REVISION_REQUESTED: "secondary",
  APPROVED: "default",
  REJECTED: "destructive",
};

export function WorkflowInbox({
  initial,
  total,
  totalIsExact = true,
  page,
  pageSize,
  filters,
  userId,
  permissions,
}: {
  initial: WorkflowDto[];
  total: number;
  /** False when `total` is a FLOOR — see WorkflowPageDto. */
  totalIsExact?: boolean;
  page: number;
  pageSize: number;
  filters: { type: string; state: string; q: string; mine: boolean };
  userId: string;
  permissions: string[];
}) {
  const router = useRouter();
  const has = (p: string) => permissions.includes(p);
  const canCreate = has(WORKFLOW_PERMISSIONS.CREATE);
  const canVeto = has(WORKFLOW_PERMISSIONS.VETO);
  /** Keep the filters when moving between pages — losing them on page 2 makes
   *  the register unsearchable again the moment a search matches more than one
   *  page of results. */
  const pageHref = (n: number) => {
    const params = new URLSearchParams();
    if (filters.q) params.set("q", filters.q);
    if (filters.type) params.set("type", filters.type);
    if (filters.state) params.set("state", filters.state);
    if (filters.mine) params.set("mine", "1");
    if (n > 1) params.set("page", String(n));
    const s = params.toString();
    return s ? `/workflows?${s}` : "/workflows";
  };

  const [type, setType] = React.useState<WorkflowType>("STAFF_REQUEST");
  const [title, setTitle] = React.useState("");
  const [category, setCategory] = React.useState<SpecialRequestCategory>("EQUIPMENT");
  const [details, setDetails] = React.useState("");
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  // A VETO NEEDS A WORD BACK, and WHICH word depends on when it was cast.
  //
  // A veto on a PENDING_REVIEW request STOPS it: no reactor has run and nothing
  // has taken effect. A veto on an APPROVED one cannot — the approval already
  // ran, so the role was granted, the charges are on invoices, the marks are
  // published, and the engine's REJECTED fan-out is a no-op in every module.
  // Proven live: a vetoed junior-admin appointment left the role on the account.
  //
  // The board member pressing this is the person who most needs to know which
  // of the two they just did, so the notice differs and the button does too.
  const [notice, setNotice] = React.useState<string | null>(null);
  // THE NOTE THAT TRAVELS WITH A DECISION.
  //
  // `POST :id/review`, `:id/submit` and `:id/veto` have ALWAYS accepted
  // `comments`, the engine has always written them into the immutable trail, and
  // `WorkflowChain` has always rendered them — and every button here posted an
  // empty body. So the one field that makes a revision request actionable was
  // reachable by nothing, which is the same shape as the meeting page ignoring
  // its own `?open=1` filter and provisioning never sending `country`.
  //
  // Keyed per request: two rows open at once must not share a draft.
  const [note, setNote] = React.useState<Record<string, string>>({});
  const noteOf = (id: string) => (note[id] ?? "").trim();
  // Only the types this user may initiate (PO needs finance, disciplinary needs
  // rbac.manage, content-publish is system-only).
  const initiatableTypes = WORKFLOW_TYPES.filter((t) => canInitiateWorkflowType(t, permissions));

  // Optional initiator routing: pick 2–3 named senior staff as the approval
  // chain. Empty = the type's default route. The API re-validates everything
  // (distinct, reviewer-capable, never the initiator).
  const [approverOptions, setApproverOptions] = React.useState<Serialized<WorkflowApproverOptionDto>[]>([]);
  const [route, setRoute] = React.useState<string[]>(["", "", ""]);
  React.useEffect(() => {
    if (!canCreate) return;
    let live = true;
    fetch("/api/sms/workflows/approvers")
      .then((r) => (r.ok ? r.json() : []))
      .then((opts: Serialized<WorkflowApproverOptionDto>[]) => { if (live) setApproverOptions(opts); })
      .catch(() => undefined);
    return () => { live = false; };
  }, [canCreate]);
  const pickedRoute = route.filter(Boolean);

  // All mutating calls go through the same-origin BFF, which injects the Bearer.
  const call = async (path: string, body: unknown, key: string, okNotice?: string) => {
    setBusy(key);
    setError(null);
    setNotice(null);
    const res = await fetch(`/api/sms/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    setBusy(null);
    if (!res.ok) {
      // The SERVER's reason first; these are only fallbacks. A fixed sentence
      // per status told people they had initiated a request they had not —
      // a 403 has several causes and the page knows none of them.
      setError(
        await readApiError(
          res,
          res.status === 409
            ? "That action isn't allowed from the request's current state."
            : res.status === 403
              ? "You can't take that action on this request."
              : undefined,
        ),
      );
      return;
    }
    if (okNotice) setNotice(okNotice);
    router.refresh();
  };

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    const isSpecial = type === "STAFF_REQUEST";
    const finalTitle =
      title.trim() || (isSpecial ? `${category.replace(/_/g, " ").toLowerCase()} request` : "");
    if (!finalTitle) return;
    if (pickedRoute.length === 1) {
      setError("A routed approval needs at least 2 approvers (or leave routing empty for the default).");
      return;
    }
    if (new Set(pickedRoute).size !== pickedRoute.length) {
      setError("Each approval stage must be a different person.");
      return;
    }
    const payload = isSpecial ? { category, details: details.trim() } : {};
    await call(
      "workflows",
      { type, title: finalTitle, payload, ...(pickedRoute.length >= 2 ? { approverIds: pickedRoute } : {}) },
      "create",
      "Request created as a draft. Attach any files the approvers need on it below, then press Submit for review.",
    );
    setTitle("");
    setDetails("");
    setRoute(["", "", ""]);
  };

  // Which transitions are legal from this state, given the actor's permissions
  // and separation of duties. The API re-checks all of this.
  function actionsFor(w: WorkflowDto): { action: string; label: string; variant?: "default" | "destructive" | "outline"; disabled?: boolean; run: () => void }[] {
    const legal = WORKFLOW_TRANSITIONS[w.state as WorkflowState] ?? {};
    const isInitiator = w.initiatorId === userId;
    const out: ReturnType<typeof actionsFor> = [];

    if ("SUBMIT" in legal && canCreate && isInitiator) {
      out.push({
        action: "SUBMIT",
        label: "Submit for review",
        // The initiator's side of the loop: what they changed, in answer to the
        // instruction they were sent. Optional on a FIRST submission, where
        // there is nothing to answer.
        run: () =>
          call(`workflows/${w.id}/submit`, { comments: noteOf(w.id) || undefined }, `${w.id}:submit`),
      });
    }
    // `awaitingMe` is the SERVER's answer to "can this person decide this now",
    // computed with the same rule the engine enforces. It was `canReview &&
    // !isInitiator`, i.e. the GENERIC workflow.review — so every pending row
    // offered Approve / Reject / Request revision to anyone holding it, while
    // the engine decides by the current stage's granular permission, by whether
    // you already acted on an earlier stage, and by whether the stage is routed
    // to somebody else. A school_admin met "You are not the Principal (final)
    // approver" on a row this page had just invited them to approve.
    //
    // And NOT gated on `workflow.review` at all: that left the bursar — whose
    // `fee.approve` IS the stage on the money-control and fee-schedule chains,
    // and who deliberately does not hold `workflow.review` — with rows the API
    // let them decide and no buttons to decide them with.
    if (w.awaitingMe) {
      out.push({
        action: "APPROVE",
        label: "Approve",
        run: () =>
          call(
            `workflows/${w.id}/review`,
            { action: "APPROVE", comments: noteOf(w.id) || undefined },
            `${w.id}:approve`,
          ),
      });
      out.push({
        action: "REQUEST_REVISION",
        label: "Request revision",
        variant: "outline",
        // REQUIRED here and nowhere else: an approval speaks for itself and a
        // rejection ends the matter, but sending something back asks somebody to
        // change something and only the reviewer knows what. The API refuses an
        // empty one too, so this is a courtesy rather than the control.
        disabled: !noteOf(w.id),
        run: () =>
          call(
            `workflows/${w.id}/review`,
            { action: "REQUEST_REVISION", comments: noteOf(w.id) },
            `${w.id}:revise`,
          ),
      });
      out.push({
        action: "REJECT",
        label: "Reject",
        variant: "destructive",
        run: () =>
          call(
            `workflows/${w.id}/review`,
            { action: "REJECT", comments: noteOf(w.id) || undefined },
            `${w.id}:reject`,
          ),
      });
    }
    if ("VETO" in legal && canVeto) {
      // WHEREVER THE ENGINE ALLOWS IT, which is now two states rather than one.
      //
      // This carried `&& w.state === "APPROVED"` on top of `"VETO" in legal` —
      // a second copy of the transition rule, in the UI, that outlived the rule
      // itself. Once the board could stop a request while it was still under
      // review, that redundant clause made the new power unreachable from any
      // screen: the server accepted a veto no button could send. `legal` is
      // derived from WORKFLOW_TRANSITIONS, so asking it alone cannot drift
      // again.
      const stopping = w.state === "PENDING_REVIEW";
      out.push({
        action: "VETO",
        // The two are different acts and the button says which. "Veto" on a
        // pending row reads as recording an objection; it STOPS the request.
        label: stopping ? "Veto (stop it)" : "Veto",
        variant: "destructive",
        run: () =>
          call(
            `workflows/${w.id}/veto`,
            { comments: noteOf(w.id) || undefined },
            `${w.id}:veto`,
            stopping
              ? "Vetoed. The request will not go ahead — nothing has taken effect, and everyone who would have decided it has been told."
              : "Veto recorded. It does NOT undo what the approval already did — reverse that in the module it belongs to. Everyone who approved it has been told.",
          ),
      });
    }
    return out;
  }

  return (
    <div className="space-y-6">
      {canCreate && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">New request</CardTitle>
            <CardDescription>Creates a DRAFT you then submit for review.</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={create} className="flex flex-col gap-3 sm:flex-row sm:items-end">
              <div className="space-y-1.5">
                <Label htmlFor="wf-type">Type</Label>
                <select
                  id="wf-type"
                  value={type}
                  onChange={(e) => setType(e.target.value as WorkflowType)}
                  className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                >
                  {initiatableTypes.map((t) => (
                    <option key={t} value={t}>
                      {WORKFLOW_TYPE_META[t].label}
                    </option>
                  ))}
                </select>
              </div>
              {type === "STAFF_REQUEST" && (
                <div className="space-y-1.5">
                  <Label htmlFor="wf-cat">Category</Label>
                  <select
                    id="wf-cat"
                    value={category}
                    onChange={(e) => setCategory(e.target.value as SpecialRequestCategory)}
                    className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                  >
                    {SPECIAL_REQUEST_CATEGORIES.map((c) => (
                      <option key={c} value={c}>{c.replace(/_/g, " ").toLowerCase()}</option>
                    ))}
                  </select>
                </div>
              )}
              <div className="flex-1 space-y-1.5">
                <Label htmlFor="wf-title">Title</Label>
                <Input
                  id="wf-title"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={type === "STAFF_REQUEST" ? "Optional — defaults from category" : "e.g. Annual leave — 3 days"}
                />
              </div>
              {type === "STAFF_REQUEST" && (
                <div className="flex-1 space-y-1.5">
                  <Label htmlFor="wf-details">Details</Label>
                  <Input
                    id="wf-details"
                    value={details}
                    onChange={(e) => setDetails(e.target.value)}
                    placeholder="What you need and why"
                  />
                </div>
              )}
              <Button type="submit" disabled={busy === "create"}>
                {busy === "create" ? "Creating…" : "Create"}
              </Button>
            </form>

            {approverOptions.length > 0 && (
              <div className="mt-4 space-y-2 border-t border-border pt-4">
                <Label>Route approvals to (optional)</Label>
                <p className="text-xs text-muted-foreground">
                  Pick 2 or 3 senior staff to approve in order — each stage must be a different
                  person, and you can&apos;t pick yourself. Leave empty to use the standard route.
                  The principal and school administrator can see every request either way.
                </p>
                <div className="flex flex-wrap gap-2">
                  {[0, 1, 2].map((i) => (
                    <select
                      key={i}
                      aria-label={`Approval stage ${i + 1}`}
                      value={route[i]}
                      onChange={(e) => setRoute((r) => r.map((v, j) => (j === i ? e.target.value : v)))}
                      className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                    >
                      <option value="">{i < 2 ? `Stage ${i + 1}…` : "Stage 3 (optional)…"}</option>
                      {approverOptions.map((o) => (
                        <option key={o.id} value={o.id}>
                          {o.name} ({o.roles.join(", ").replace(/_/g, " ")})
                        </option>
                      ))}
                    </select>
                  ))}
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {error && <p className="text-sm text-destructive">{error}</p>}
      {notice && <p className="text-sm font-medium text-foreground">{notice}</p>}

      {/* FINDING one request, months later. The register is the school's
          maker-checker record, and reading it used to mean scrolling the 500
          most recent cards — past which nothing could be reached at all. Every
          control here narrows the query in the database. */}
      <form method="GET" className="flex flex-wrap items-end gap-2 rounded-md border border-border p-3">
        <div className="space-y-1.5">
          <Label htmlFor="wf-q" className="text-xs">Search title</Label>
          <Input id="wf-q" name="q" defaultValue={filters.q} placeholder="e.g. Leave: Annual" className="w-52" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="wf-type" className="text-xs">Type</Label>
          <select id="wf-type" name="type" defaultValue={filters.type}
            className="h-9 rounded-md border border-input bg-background px-2 text-sm">
            <option value="">Any</option>
            {WORKFLOW_TYPES.map((t) => (
              <option key={t} value={t}>{t.replace(/_/g, " ")}</option>
            ))}
          </select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="wf-state" className="text-xs">State</Label>
          <select id="wf-state" name="state" defaultValue={filters.state}
            className="h-9 rounded-md border border-input bg-background px-2 text-sm">
            <option value="">Any</option>
            {["DRAFT", "PENDING_REVIEW", "REVISION_REQUESTED", "APPROVED", "REJECTED"].map((st) => (
              <option key={st} value={st}>{st.replace(/_/g, " ")}</option>
            ))}
          </select>
        </div>
        <label className="flex h-9 items-center gap-1.5 text-sm">
          <input type="checkbox" name="mine" value="1" defaultChecked={filters.mine} />
          Waiting on me
        </label>
        <Button type="submit" size="sm">Filter</Button>
        {(filters.q || filters.type || filters.state || filters.mine) && (
          <Button type="button" size="sm" variant="outline" onClick={() => router.push("/workflows")}>
            Clear
          </Button>
        )}
      </form>

      {initial.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {filters.q || filters.type || filters.state || filters.mine
            ? "No requests match those filters."
            : "No requests yet."}
        </p>
      ) : (
        <div className="space-y-3">
          {/* The page is titled "everything waiting on you" and the list is the
              whole school's register — leadership can see what is in flight,
              which is deliberate. So say which is which, rather than leaving a
              reviewer to work out that most of a long list is not theirs. */}
          {(() => {
            const mine = initial.filter((w) => w.awaitingMe).length;
            const stuck = initial.filter((w) => w.stalled).length;
            const from = (page - 1) * pageSize + 1;
            const to = Math.min(page * pageSize, total);
            return (
              <p className="text-sm text-muted-foreground">
                {mine === 0
                  ? "Nothing on this page is waiting on your decision."
                  : `${mine} ${mine === 1 ? "request is" : "requests are"} waiting on your decision.`}{" "}
                {/* Say what is being SHOWN out of what MATCHES. A register that
                    silently truncates reads as a complete answer. */}
                <span>
                  {/* "of at least" only where the scan genuinely stopped short.
                      A count that might be a floor must not be printed as a
                      count — that is the shape this queue was fixed for: it
                      reported its own cap of 500 while 666 waited. */}
                  Showing {from}–{to} of {totalIsExact ? "" : "at least "}
                  {total}
                  {filters.q || filters.type || filters.state || filters.mine ? " matching" : ""}.
                </span>{" "}
                {/* The one fact on this page that nobody will ever find out any
                    other way. A stranded request looks exactly like a request
                    somebody has not got round to. */}
                {stuck > 0 && (
                  <span className="text-destructive">
                    {stuck === 1 ? "1 request cannot" : `${stuck} requests cannot`} be approved by
                    anyone here.
                  </span>
                )}
              </p>
            );
          })()}
          {[...initial]
            .sort((a, b) => Number(b.awaitingMe) - Number(a.awaitingMe))
            .map((w) => {
            const actions = actionsFor(w);
            return (
              <Card key={w.id}>
                <CardHeader className="flex flex-row items-start justify-between gap-3 space-y-0">
                  <div>
                    <CardTitle className="text-base">{w.title}</CardTitle>
                    <CardDescription>
                      {WORKFLOW_TYPE_META[w.type as WorkflowType]?.label ?? w.type.replace(/_/g, " ").toLowerCase()} ·{" "}
                      {w.initiatorId === userId ? "you initiated" : "from a colleague"}
                    </CardDescription>
                    {/* The facts behind the request. An approver deciding on a
                        title alone is guessing — and on a student exit, what
                        they are approving is the end of a child's access. */}
                    {w.summary && (
                      <p className="mt-1 text-sm text-muted-foreground">{w.summary}</p>
                    )}
                    {w.attachmentCount > 0 && (
                      <p className="mt-1 text-xs text-muted-foreground">
                        {w.attachmentCount} file{w.attachmentCount === 1 ? "" : "s"} attached
                      </p>
                    )}
                    {/* SEE IT BEFORE DECIDING IT — the lesson, the paper, the
                        marks. The inbox offered Approve on a title alone. */}
                    {w.link && (
                      <a href={w.link} className="mt-1 inline-block text-sm text-primary hover:underline">
                        Open what you are approving →
                      </a>
                    )}
                    {/* Who decided what, and whether under a temporary grant.
                        The endpoint behind this existed and nothing called it. */}
                    {/* Says the FIX, not just the fault: this is one role
                        assignment away, and an administrator cannot be expected
                        to infer that from a request that simply never moves. */}
                    {w.stalled && (
                      <p className="mt-1 text-sm text-destructive">
                        Waiting at
                        {w.stageLabel ? ` the ${w.stageLabel} stage` : " this stage"}, which nobody
                        still at the school can decide. Give that duty to a member of staff on the
                        Roles page and this will move.
                      </p>
                    )}
                    {/* The files the approvers decide on — attachable by the
                        initiator before submission or after a revision request. */}
                    <WorkflowAttachments
                      requestId={w.id}
                      count={w.attachmentCount}
                      mayEdit={w.initiatorId === userId && (w.state === "DRAFT" || w.state === "REVISION_REQUESTED")}
                    />
                    <WorkflowChain requestId={w.id} />
                  </div>
                  <div className="flex flex-col items-end gap-1">
                    <Badge variant={STATE_VARIANT[w.state] ?? "secondary"}>
                      {w.state.replace("_", " ")}
                    </Badge>
                    {w.awaitingMe && <Badge variant="outline">Waiting on you</Badge>}
                    {w.stalled && <Badge variant="destructive">Nobody can approve</Badge>}
                    {w.stageCount > 0 && w.state === "PENDING_REVIEW" && (
                      <span className="text-xs text-muted-foreground">
                        Stage {w.currentStage + 1}/{w.stageCount}
                        {w.stageLabel ? ` · ${w.stageLabel}` : ""}
                      </span>
                    )}
                  </div>
                </CardHeader>
                {actions.length > 0 && (
                  <CardContent className="space-y-2">
                    {/* THE NOTE TRAVELS WITH WHATEVER BUTTON IS PRESSED, and it
                        is the same box on both sides of the loop: a reviewer
                        types the instruction, and the person who raised it
                        answers with what they changed when they resubmit. Both
                        land in the immutable trail above, so the conversation
                        stays attached to the request rather than living in two
                        inboxes. */}
                    <div className="space-y-1.5">
                      <Label htmlFor={`note-${w.id}`}>
                        {w.awaitingMe
                          ? "Note for the person who raised this"
                          : "Note (what you changed, or anything the reviewer should know)"}
                      </Label>
                      <Textarea
                        id={`note-${w.id}`}
                        rows={2}
                        value={note[w.id] ?? ""}
                        onChange={(e) => setNote((m) => ({ ...m, [w.id]: e.target.value }))}
                        placeholder={
                          w.awaitingMe
                            ? "Required to send back for changes — say what needs to change."
                            : "Optional."
                        }
                      />
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {actions.map((a) => (
                        <Button
                          key={a.action}
                          size="sm"
                          variant={a.variant ?? "default"}
                          disabled={busy?.startsWith(w.id) || a.disabled}
                          title={
                            a.disabled && a.action === "REQUEST_REVISION"
                              ? "Say what needs to change first"
                              : undefined
                          }
                          onClick={a.run}
                        >
                          {a.label}
                        </Button>
                      ))}
                    </div>
                  </CardContent>
                )}
              </Card>
            );
          })}
          {total > pageSize && (
            <div className="flex items-center justify-between pt-1">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={page <= 1}
                onClick={() => router.push(pageHref(page - 1))}
              >
                Previous
              </Button>
              <span className="text-xs text-muted-foreground">
                Page {page} of {Math.max(1, Math.ceil(total / pageSize))}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={page * pageSize >= total}
                onClick={() => router.push(pageHref(page + 1))}
              >
                Next
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
