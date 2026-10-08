"use client";

// =============================================================================
// FileAttach — the ONE browser half of "attach a file" (client)
// =============================================================================
// presign → PUT the bytes straight to storage → confirm. The server checks the
// bytes on confirm (they arrived, they fit, they are a PDF / JPEG / PNG by their
// contents — `verifyUploadedFile`); the checks here are only friction that
// saves a wasted upload, never the control.
//
// Shared by approval-request attachments and discipline evidence, so the two
// cannot drift into different rules about what a file may be. A failure SAYS
// which step failed, and nothing is recorded, so the person can simply retry.
// =============================================================================

import * as React from "react";
import { ACCEPTED_UPLOAD_TYPES, MAX_UPLOAD_BYTES } from "@sms/types";
import { readApiError } from "@/lib/api-error";
import { Button } from "@/components/ui/button";


export function FileAttach({
  presignPath,
  confirmPath,
  label = "Attach a file",
  disabled = false,
  onAttached,
  accept = ACCEPTED_UPLOAD_TYPES,
  maxBytes = MAX_UPLOAD_BYTES,
  typeHint = "PDF, JPEG or PNG",
  wrongTypeMessage = "Please choose a PDF, a JPEG photo or a PNG image.",
}: {
  /** BFF-relative, e.g. `workflows/<id>/attachments/presign`. */
  presignPath: string;
  confirmPath: string;
  label?: string;
  disabled?: boolean;
  /** Called with the confirm response once the server has accepted the file. */
  onAttached: (confirmed: unknown) => void;
  /** What this feature takes (the server re-checks the bytes). Defaults to the
   *  document set; a lesson video passes `["video/mp4"]` and its own ceiling. */
  accept?: readonly string[];
  maxBytes?: number;
  typeHint?: string;
  wrongTypeMessage?: string;
}) {
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<{ text: string; ok: boolean } | null>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);

  const onPick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    const clear = () => {
      if (inputRef.current) inputRef.current.value = "";
    };
    if (!file) return;
    if (!accept.includes(file.type)) {
      setMsg({ text: wrongTypeMessage, ok: false });
      clear();
      return;
    }
    if (file.size > maxBytes) {
      setMsg({ text: `That file is ${(file.size / 1024 / 1024).toFixed(1)} MB. The limit is ${sizeLabel(maxBytes)}.`, ok: false });
      clear();
      return;
    }
    setBusy(true);
    setMsg({ text: `Uploading ${file.name}…`, ok: true });
    try {
      const pres = await fetch(`/api/sms/${presignPath}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileName: file.name, contentType: file.type, sizeBytes: file.size }),
      });
      if (!pres.ok) throw new Error(await readApiError(pres));
      const { url, key } = (await pres.json()) as { url: string; key: string };
      const put = await fetch(url, { method: "PUT", body: file, headers: { "Content-Type": file.type } });
      if (!put.ok) throw new Error(`The file did not reach storage (${put.status}). Please try again.`);
      const conf = await fetch(`/api/sms/${confirmPath}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key, fileName: file.name }),
      });
      if (!conf.ok) throw new Error(await readApiError(conf));
      const confirmed = await conf.json().catch(() => null);
      setMsg({ text: `Attached ${file.name}.`, ok: true });
      onAttached(confirmed);
    } catch (err) {
      setMsg({ text: err instanceof Error ? err.message : "The upload failed. Please try again.", ok: false });
    } finally {
      setBusy(false);
      clear();
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <input ref={inputRef} type="file" accept={accept.join(",")} className="hidden" onChange={onPick} aria-label={label} />
      <Button type="button" size="sm" variant="outline" disabled={busy || disabled} onClick={() => inputRef.current?.click()}>
        {busy ? "Uploading…" : label}
      </Button>
      <span className="text-xs text-muted-foreground">{typeHint} · up to {sizeLabel(maxBytes)}</span>
      {msg && (
        <span role="status" className={msg.ok ? "text-xs text-muted-foreground" : "text-xs text-destructive"}>
          {msg.text}
        </span>
      )}
    </div>
  );
}

/** Open a file through a route that returns `{ url }` — in a new tab. */
export async function openFile(path: string): Promise<string | null> {
  const res = await fetch(`/api/sms/${path}`, { cache: "no-store" });
  if (!res.ok) return readApiError(res, res.status === 404 ? "That file is not available to you." : undefined);
  const { url } = (await res.json()) as { url: string };
  window.open(url, "_blank", "noopener");
  return null;
}

const sizeLabel = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.round(n / 1024 / 1024)} MB`);
