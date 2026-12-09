"use client";

// Your email address: the real mailbox school notices, receipts and a forgotten
// password's reset link go to. The sign-in ID is usually NOT a mailbox, so
// without one a person is reachable in-app only and cannot reset their
// password. A change needs the password again (whoever holds this address holds
// the account) and takes effect only when the link sent to the NEW address is
// opened.

import * as React from "react";
import type { RecoveryEmailStatusDto, Serialized } from "@sms/types";
import { postWithStepUp } from "@/lib/stepup";
import { readApiError } from "@/lib/api-error";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export function RecoveryEmailCard({ status }: { status: Serialized<RecoveryEmailStatusDto> | null }) {
  const [address, setAddress] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<string | null>(null);

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!address.trim()) return;
    setBusy(true);
    setMsg(null);
    const res = await postWithStepUp("security/recovery-email", { email: address.trim() });
    setBusy(false);
    if (res.ok) {
      setMsg(
        `We sent a confirmation link to ${address.trim()}. Open it within 24 hours to finish. Check the spam folder if it is not in the inbox.`,
      );
      setAddress("");
    } else setMsg(await readApiError(res));
  };

  // Missing if EITHER destination is nowhere: notices that can only arrive
  // in-app, or a reset that cannot be sent at all.
  const noNotices = Boolean(status && status.needed && !status.noticesGoTo);
  const noReset = Boolean(status && status.needed && !status.resetGoesTo);
  const missing = noNotices || noReset;
  const nowhere = (what: string) => (
    <span className="font-medium text-amber-600 dark:text-amber-400">nowhere: {what}</span>
  );

  return (
    <Card id="recovery-email" className={missing ? "border-amber-500/60" : undefined}>
      <CardHeader>
        <CardTitle className="text-base">Your email address</CardTitle>
        <CardDescription>
          School notices, receipts and password-reset links are sent here. Use an address you actually read,
          such as your own Gmail or work email.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {status === null ? (
          <p className="text-sm text-muted-foreground">Your email address could not be loaded. Refresh to try again.</p>
        ) : (
          <dl className="grid gap-1 text-sm sm:grid-cols-[12rem_1fr]">
            <dt className="text-muted-foreground">You sign in as</dt>
            <dd className="font-mono">{status.signInId}</dd>
            <dt className="text-muted-foreground">Email address on file</dt>
            <dd>{status.recoveryEmail ?? <span className="text-muted-foreground">none</span>}</dd>
            <dt className="text-muted-foreground">School notices go to</dt>
            <dd>{status.noticesGoTo ?? nowhere("notices reach you in the app only. Add an email address below.")}</dd>
            <dt className="text-muted-foreground">Password resets go to</dt>
            <dd>
              {status.resetGoesTo ??
                nowhere("if you forget your password you cannot reset it yourself. Add an email address below.")}
            </dd>
          </dl>
        )}
        <form onSubmit={send} className="flex flex-wrap items-end gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="acct-recovery">{status?.recoveryEmail ? "New email address" : "Email address"}</Label>
            <Input
              id="acct-recovery"
              type="email"
              autoComplete="email"
              placeholder="name@gmail.com"
              className="w-72"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              required
            />
          </div>
          <Button type="submit" disabled={busy || !address.trim()}>
            {busy ? "Sending…" : "Save and send confirmation link"}
          </Button>
        </form>
        <p className="text-xs text-muted-foreground">
          You will be asked for your password first. The new address is used only after you open the link we send
          to it, so a typo can never send your mail to a stranger. Your previous address (if any) is told about
          the change.
        </p>
        {msg && <p className="text-sm text-muted-foreground" role="status">{msg}</p>}
      </CardContent>
    </Card>
  );
}
