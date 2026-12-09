"use client";

import * as React from "react";
import { readApiError } from "@/lib/api-error";
import { readJson } from "@/lib/read-json";
import { Button } from "@/components/ui/button";

export function ConfirmRecoveryEmail({ token }: { token: string }) {
  const [busy, setBusy] = React.useState(false);
  const [done, setDone] = React.useState<string | null>(null);
  const [err, setErr] = React.useState<string | null>(null);

  if (!token) {
    return <p className="text-sm">This link is incomplete. Open the whole link from the email, or request a new one on your Account page.</p>;
  }
  if (done) {
    return (
      <div className="space-y-3 text-sm">
        <p>
          Confirmed. School notices and password-reset links will now go to <span className="font-medium">{done}</span>.
        </p>
        <a href="/login"><Button className="w-full">Go to sign in</Button></a>
      </div>
    );
  }

  const confirm = async () => {
    setBusy(true);
    setErr(null);
    const res = await fetch("/api/public/recovery-email/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
    setBusy(false);
    if (res.ok) {
      const body = await readJson<{ recoveryEmail: string }>(res);
      setDone(body?.recoveryEmail ?? "this address");
    } else {
      setErr(await readApiError(res, "This link is invalid or has expired. Request a new one on your Account page."));
    }
  };

  return (
    <div className="space-y-3">
      <Button className="w-full" onClick={confirm} disabled={busy}>
        {busy ? "Confirming…" : "Confirm this email address"}
      </Button>
      {err && <p className="text-sm text-destructive" role="alert">{err}</p>}
    </div>
  );
}
