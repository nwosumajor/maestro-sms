"use client";

import * as React from "react";
import { interpretApiError } from "@/lib/api-error";

/** A pupil's handed-in file: a signed link, asked for only when clicked (it is
 *  short-lived, and every read is audited). For the pupil, their guardian and
 *  the subject's teacher; the server decides. */
export function SubmissionFileLink({ submissionId, name }: { submissionId: string; name: string }) {
  const [msg, setMsg] = React.useState<string | null>(null);
  const open = async () => {
    setMsg(null);
    const res = await fetch(`/api/sms/content/submissions/${submissionId}/file`);
    if (!res.ok) return setMsg(interpretApiError(res.status));
    const { url } = (await res.json()) as { url: string };
    window.location.href = url;
  };
  return (
    <p className="mt-2 text-sm">
      📎{" "}
      <button type="button" className="underline" onClick={open}>
        {name}
      </button>
      {msg && <span className="ml-2 text-xs text-destructive">{msg}</span>}
    </p>
  );
}
