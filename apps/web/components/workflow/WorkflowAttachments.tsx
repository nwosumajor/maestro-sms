"use client";

// =============================================================================
// WorkflowAttachments — the files on one approval request (client)
// =============================================================================
// The initiator attaches them (a receipt, a quotation, a sick note) while the
// request is a DRAFT or sent back for revision; everyone who may read the
// request can OPEN them. Frozen under review, so every approver decides on the
// same documents — the server enforces that and records each file's hash on
// the decision; this only decides which controls are worth drawing.
//
// Loaded only for a card that HAS files or that the reader can still add to,
// so the inbox does not fetch a detail per row for nothing.
// =============================================================================

import type { Serialized, WorkflowAttachmentDto, WorkflowDetailDto } from "@sms/types";
import { MAX_WORKFLOW_ATTACHMENTS } from "@sms/types";
import * as React from "react";
import { readApiError } from "@/lib/api-error";
import { Button } from "@/components/ui/button";
import { FileAttach, openFile } from "@/components/ui/file-attach";
import { useFormat } from "@/components/shell/RegionProvider";

type Attachment = Serialized<WorkflowAttachmentDto>;

const kindOf = (t: string) => (t === "application/pdf" ? "PDF" : t === "image/jpeg" ? "Photo" : t === "image/png" ? "Image" : "File");
const sizeOf = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export function WorkflowAttachments({
  requestId,
  count,
  mayEdit,
}: {
  requestId: string;
  /** From the inbox row — whether there is anything to load at all. */
  count: number;
  /** The reader initiated it and it is a DRAFT or sent back. The server decides. */
  mayEdit: boolean;
}) {
  const [files, setFiles] = React.useState<Attachment[] | null>(null);
  const [editable, setEditable] = React.useState(false);
  const [restricted, setRestricted] = React.useState(false);
  const [retainUntil, setRetainUntil] = React.useState<string | null>(null);
  const { shortDate } = useFormat();
  const [failed, setFailed] = React.useState(false);
  const [msg, setMsg] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    try {
      const res = await fetch(`/api/sms/workflows/${requestId}`, { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const d = (await res.json()) as Serialized<WorkflowDetailDto>;
      setFiles(d.attachments);
      setEditable(d.canEditAttachments);
      setRestricted(d.attachmentsRestricted);
      setRetainUntil(d.attachmentsRetainUntil);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [requestId]);

  React.useEffect(() => {
    if (count > 0 || mayEdit) void load();
  }, [count, mayEdit, load]);

  if (count === 0 && !mayEdit) return null;
  if (failed) {
    return (
      <p className="mt-2 text-sm text-destructive">
        Could not load this request&rsquo;s files. Reload to try again — this is not a report that there are none.
      </p>
    );
  }
  if (!files) return <p className="mt-2 text-xs text-muted-foreground">Loading files…</p>;
  // A sick note on someone else's leave: the reader may see the request but
  // not the document. SAID, so an empty list is never mistaken for "no file".
  if (restricted) {
    return (
      <p className="mt-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
        {count} supporting document{count === 1 ? "" : "s"} attached — visible only to the applicant, the people
        deciding this request, and HR.
      </p>
    );
  }

  const open = async (a: Attachment) => {
    setMsg(null);
    setBusy(a.id);
    const err = await openFile(`workflows/${requestId}/attachments/${a.id}/url`).catch(() => "Could not open the file.");
    setBusy(null);
    if (err) setMsg(err);
  };
  const remove = async (a: Attachment) => {
    setMsg(null);
    setBusy(a.id);
    try {
      const res = await fetch(`/api/sms/workflows/${requestId}/attachments/${a.id}`, { method: "DELETE" });
      if (!res.ok) setMsg(await readApiError(res));
      else await load();
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="mt-2 space-y-2 rounded-md border border-border p-3">
      <p className="text-xs font-medium text-muted-foreground">
        Files ({files.length}
        {editable ? ` of ${MAX_WORKFLOW_ATTACHMENTS}` : ""})
        {!editable && files.length > 0 && " — fixed while under review; each decision records exactly these files"}
      </p>
      {/* THE RETENTION DATE, stated where the files are — six years after the
          decision, then the bytes go and the name and fingerprint stay. */}
      {retainUntil && files.some((f) => !f.removedAt) && (
        <p className="text-xs text-muted-foreground">Kept until {shortDate(retainUntil)} (six years after the decision).</p>
      )}
      {files.length === 0 && <p className="text-xs text-muted-foreground">No files attached.</p>}
      <ul className="space-y-1">
        {files.map((a) => (
          <li key={a.id} className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-medium">{a.fileName}</span>
            <span className="text-xs text-muted-foreground">
              {kindOf(a.contentType)} · {sizeOf(a.sizeBytes)}
            </span>
            {a.removedAt ? (
              <span className="text-xs text-muted-foreground">
                removed {shortDate(a.removedAt)} under the six-year retention rule — its name and fingerprint stay on the record
              </span>
            ) : (
              <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy === a.id} onClick={() => void open(a)}>
                View
              </Button>
            )}
            {editable && (
              <Button size="sm" variant="ghost" className="h-7 text-xs" disabled={busy === a.id} onClick={() => void remove(a)}>
                Remove
              </Button>
            )}
          </li>
        ))}
      </ul>
      {editable && files.length < MAX_WORKFLOW_ATTACHMENTS && (
        <FileAttach
          presignPath={`workflows/${requestId}/attachments/presign`}
          confirmPath={`workflows/${requestId}/attachments/confirm`}
          label="Attach a file for the approvers"
          onAttached={() => void load()}
        />
      )}
      {msg && <p className="text-xs text-destructive">{msg}</p>}
    </div>
  );
}
