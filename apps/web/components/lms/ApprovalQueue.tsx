"use client";

// =============================================================================
// ApprovalQueue — head teacher / principal review pending LMS content (client)
// =============================================================================
// Content publishes through a TWO-person chain: head teacher, then principal.
// This list is every pending item in the school, so each row says which stage
// it waits at, and the decision buttons appear only where the server says the
// reader can act (`approval.awaitingMe`, the engine's own rule) — before, both
// approvers were offered Approve on every row and refused on half of them.
//
// The outcome is the SERVER's: an approval at the head teacher's stage passes
// the item to the principal and publishes nothing, so "Published." is only said
// when the returned status is PUBLISHED.
// =============================================================================

import type { LmsContentDto, Serialized } from "@sms/types";
import { readApiError } from "@/lib/api-error";
import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";

type Content = Serialized<LmsContentDto>;
type Action = "APPROVE" | "REJECT" | "REQUEST_REVISION";

function outcome(action: Action, status: string | undefined): string {
  if (action === "REJECT") return "Rejected — the teacher has been told.";
  if (action === "REQUEST_REVISION") return "Sent back to the teacher for revision.";
  return status === "PUBLISHED"
    ? "Approved and published — pupils who take the subject have been told."
    : "Approved — it now goes to the principal for final approval.";
}

function Row({ c, onDone }: { c: Content; onDone: (msg: string, ok: boolean) => void }) {
  const [note, setNote] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const canAct = c.approval?.awaitingMe ?? false;

  const act = async (action: Action) => {
    setBusy(true);
    try {
      const res = await fetch(`/api/sms/content/${c.id}/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...(note.trim() ? { comments: note.trim() } : {}) }),
      });
      if (!res.ok) {
        onDone(await readApiError(res), false);
        return;
      }
      const after = (await res.json().catch(() => null)) as { status?: string } | null;
      onDone(`“${c.title}”: ${outcome(action, after?.status)}`, true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          <Link href={`/content/${c.id}`} className="hover:underline">
            {c.title}
          </Link>
          {c.approval?.stage && (
            <Badge variant={canAct ? "default" : "secondary"}>
              {canAct ? `Waiting on you · ${c.approval.stage}` : `With ${c.approval.stage}`}
            </Badge>
          )}
        </CardTitle>
        <CardDescription>
          {c.type.replace(/_/g, " ").toLowerCase()} · by {c.authorName}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {canAct ? (
          <>
            <Textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Note to the teacher (optional — say what to change if you send it back)"
              rows={2}
              disabled={busy}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Link href={`/content/${c.id}`} className={buttonVariants({ size: "sm", variant: "outline" })}>
                Open
              </Link>
              <Button size="sm" disabled={busy} onClick={() => act("APPROVE")}>
                {c.approval?.final ? "Approve & publish" : "Approve → principal"}
              </Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => act("REQUEST_REVISION")}>
                Request revision
              </Button>
              <Button size="sm" variant="destructive" disabled={busy} onClick={() => act("REJECT")}>
                Reject
              </Button>
            </div>
          </>
        ) : (
          <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <Link href={`/content/${c.id}`} className={buttonVariants({ size: "sm", variant: "outline" })}>
              Open
            </Link>
            <span>
              {c.approval?.stage
                ? `Waiting for the ${c.approval.stage.replace(/ \(final\)$/, "").toLowerCase()} — nothing for you to do yet.`
                : "Not awaiting your decision."}
            </span>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export function ApprovalQueue({ initial }: { initial: Content[] }) {
  const router = useRouter();
  const [msg, setMsg] = React.useState<{ text: string; ok: boolean } | null>(null);

  if (initial.length === 0) {
    return (
      <>
        {msg && <p className={msg.ok ? "text-sm text-muted-foreground" : "text-sm text-destructive"}>{msg.text}</p>}
        <p className="text-sm text-muted-foreground">Nothing awaiting approval.</p>
      </>
    );
  }

  // Yours first: the rows waiting on the reader are the reason they opened the page.
  const mine = initial.filter((c) => c.approval?.awaitingMe);
  const others = initial.filter((c) => !c.approval?.awaitingMe);

  const done = (text: string, ok: boolean) => {
    setMsg({ text, ok });
    if (ok) router.refresh();
  };

  return (
    <div className="space-y-3">
      {msg && (
        <p role="status" className={msg.ok ? "text-sm text-muted-foreground" : "text-sm text-destructive"}>
          {msg.text}
        </p>
      )}
      <p className="text-sm text-muted-foreground">
        {mine.length} waiting on you · {others.length} with someone else
      </p>
      {[...mine, ...others].map((c) => (
        <Row key={c.id} c={c} onDone={done} />
      ))}
    </div>
  );
}
