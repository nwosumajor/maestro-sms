"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { RECON_RESOLUTIONS, RECON_RESOLUTION_LABELS } from "@sms/types";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { readApiError } from "@/lib/api-error";

type Assignee = { id: string; name: string };

/**
 * Working one reconciliation case (finance stage 7d): give it an owner, close it
 * saying what it was, or ask a DIFFERENT fee approver to write it off. Every
 * refusal is the server's own sentence. Shown only to fee.reconcile.manage
 * holders, and only while the case is open.
 */
export function ReconCaseActions({
  caseId,
  assignedToId,
  writeOffPending,
  closeNeedsApprover,
  assignees,
  me,
}: {
  caseId: string;
  assignedToId: string | null;
  writeOffPending: boolean;
  /** Money the school is short of: closing it goes to a second fee approver. */
  closeNeedsApprover: boolean;
  assignees: Assignee[];
  me: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [done, setDone] = React.useState<string | null>(null);
  const [owner, setOwner] = React.useState(assignedToId ?? "");
  const [resolution, setResolution] = React.useState<string>(RECON_RESOLUTIONS[0]);
  const [note, setNote] = React.useState("");
  const [why, setWhy] = React.useState("");

  const post = async (what: string, path: string, body: unknown, ok: string) => {
    setBusy(what);
    setError(null);
    setDone(null);
    const res = await fetch(`/api/sms/fees/reconciliation/cases/${caseId}/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    setBusy(null);
    if (!res.ok) return setError(await readApiError(res));
    setDone(ok);
    router.refresh();
  };

  return (
    <div className="space-y-6">
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void post("assign", "assign", { assigneeId: owner || null }, owner ? "Assigned — they have been told." : "Back in the unowned queue.");
        }}
      >
        <div className="space-y-1">
          <Label htmlFor="recon-owner">Owner</Label>
          <select
            id="recon-owner"
            value={owner}
            onChange={(e) => setOwner(e.target.value)}
            className="h-9 rounded-md border border-input bg-background px-3 text-sm"
          >
            <option value="">Nobody yet</option>
            {assignees.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
                {a.id === me ? " (you)" : ""}
              </option>
            ))}
          </select>
        </div>
        <Button type="submit" size="sm" variant="outline" disabled={busy !== null || owner === (assignedToId ?? "")}>
          {busy === "assign" ? "Saving…" : "Save owner"}
        </Button>
      </form>

      <form
        className="space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (closeNeedsApprover) {
            void post("resolve", "write-off", { resolution, note: note.trim() }, "Sent to a fee approver — it is decided under Approvals.");
          } else {
            void post("resolve", "resolve", { resolution, note: note.trim() }, "Closed.");
          }
        }}
      >
        <p className="text-sm font-medium">Close it</p>
        {writeOffPending ? (
          <p className="text-sm text-muted-foreground">A decision on this case is awaiting a fee approver under Approvals — it is decided there.</p>
        ) : (
          <>
            {closeNeedsApprover && (
              <p className="text-xs text-muted-foreground">
                This is money the school has not received, so a different fee approver decides how it closes — say how it ended and it is sent to them.
              </p>
            )}
            <div className="flex flex-wrap gap-3">
              {RECON_RESOLUTIONS.map((r) => (
                <label key={r} className="flex items-center gap-2 text-sm">
                  <input type="radio" name="resolution" value={r} checked={resolution === r} onChange={() => setResolution(r)} />
                  {RECON_RESOLUTION_LABELS[r]}
                </label>
              ))}
            </div>
            <Label htmlFor="recon-note" className="sr-only">What it was</Label>
            <Textarea id="recon-note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="What it was, and what was done — this is the record of how the case ended." rows={3} maxLength={1000} />
            <Button type="submit" size="sm" disabled={busy !== null || note.trim().length < 5}>
              {busy === "resolve" ? (closeNeedsApprover ? "Sending…" : "Closing…") : closeNeedsApprover ? "Send for approval" : "Close the case"}
            </Button>
          </>
        )}
      </form>

      {!writeOffPending && (
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            void post("writeoff", "write-off", { note: why.trim() }, "Sent to a fee approver — it is decided under Approvals.");
          }}
        >
          <p className="text-sm font-medium">Write it off</p>
          <p className="text-xs text-muted-foreground">
            When the money will not be recovered or explained. A different fee approver decides; nothing changes on any bill.
          </p>
          <Label htmlFor="recon-why" className="sr-only">Why it cannot be recovered</Label>
          <Textarea id="recon-why" value={why} onChange={(e) => setWhy(e.target.value)} placeholder="Why it cannot be recovered or explained." rows={2} maxLength={500} />
          <Button type="submit" size="sm" variant="outline" disabled={busy !== null || why.trim().length < 5}>
            {busy === "writeoff" ? "Sending…" : "Ask for a write-off"}
          </Button>
        </form>
      )}

      {error && <p className="text-sm text-destructive">{error}</p>}
      {done && <p className="text-sm text-muted-foreground">{done}</p>}
    </div>
  );
}
