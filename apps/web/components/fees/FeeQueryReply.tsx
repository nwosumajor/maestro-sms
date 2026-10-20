"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { FEE_QUERY_MESSAGE_MAX } from "@sms/types";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { readApiError } from "@/lib/api-error";

/** Reply on a fee question, or close it (stage 8c). The family and the office
 *  both use this; the server decides who is speaking as whom. */
export function FeeQueryReply({ queryId, asSchool }: { queryId: string; asSchool: boolean }) {
  const router = useRouter();
  const [message, setMessage] = React.useState("");
  const [busy, setBusy] = React.useState<"reply" | "close" | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const post = async (what: "reply" | "close") => {
    setBusy(what);
    setError(null);
    const res = await fetch(`/api/sms/fees/queries/${queryId}/${what}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: what === "reply" ? JSON.stringify({ message: message.trim() }) : "{}",
    });
    setBusy(null);
    if (!res.ok) return setError(await readApiError(res));
    if (what === "reply") setMessage("");
    router.refresh();
  };
  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        void post("reply");
      }}
    >
      <Label htmlFor="fq-reply">{asSchool ? "Answer as the school" : "Reply"}</Label>
      <Textarea id="fq-reply" value={message} onChange={(e) => setMessage(e.target.value)} rows={3} maxLength={FEE_QUERY_MESSAGE_MAX} />
      {error && <p className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={busy !== null || message.trim().length === 0}>{busy === "reply" ? "Sending…" : "Send"}</Button>
        <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void post("close")}>
          {busy === "close" ? "Closing…" : asSchool ? "Close — resolved" : "Close — my question is answered"}
        </Button>
      </div>
    </form>
  );
}
