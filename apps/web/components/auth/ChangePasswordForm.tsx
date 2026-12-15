"use client";

import * as React from "react";
import { signOut } from "next-auth/react";
import { Button } from "@/components/ui/button";
import { PasswordInput } from "@/components/ui/password-input";
import { Label } from "@/components/ui/label";

export function ChangePasswordForm({ onDone }: { onDone?: () => void } = {}) {
  const [current, setCurrent] = React.useState("");
  const [next, setNext] = React.useState("");
  const [confirm, setConfirm] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [done, setDone] = React.useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (next.length < 8) return setError("New password must be at least 8 characters.");
    if (next !== confirm) return setError("New passwords do not match.");
    if (next === current) return setError("New password must differ from the current one.");
    setBusy(true);
    const res = await fetch("/api/sms/auth/change-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ currentPassword: current, newPassword: next }),
    });
    setBusy(false);
    if (res.ok) {
      setDone(true);
      onDone?.();
      // Sign out so the next login mints a fresh session without the (now stale)
      // passwordExpired flag, THEN navigate to /login ourselves on the same
      // origin. We must NOT use signOut's own redirect: behind a reverse proxy
      // (nginx) it sends the browser to the auth server's ABSOLUTE url — which,
      // when AUTH_URL is unset, resolves to the internal container host and shows
      // "site cannot be reached". A relative window.location is always reachable
      // (same pattern as SessionIdleGuard).
      setTimeout(() => {
        void signOut({ redirect: false }).finally(() => {
          // The sign-in page says the change worked, so the family is not left
          // wondering whether it took.
          window.location.href = "/login?changed=1";
        });
      }, 1200);
      return;
    }
    if (res.status === 401) setError("Your current password is incorrect.");
    else setError("Could not change your password. Use at least 8 characters, different from the old one.");
  };

  if (done) {
    return (
      <p className="text-sm text-muted-foreground">
        Your password was changed successfully. Signing you out — sign in again with your new password.
        <span className="mt-2 block">
          Anyone else signed in as you has been signed out too.
        </span>
      </p>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor="cur">Current password</Label>
        <PasswordInput id="cur" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="new">New password</Label>
        <PasswordInput id="new" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} required />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="cfm">Confirm new password</Label>
        <PasswordInput id="cfm" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required />
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
      <Button type="submit" className="w-full" disabled={busy}>{busy ? "Saving…" : "Set new password"}</Button>
    </form>
  );
}
