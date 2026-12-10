"use client";

import * as React from "react";
import { safeRedirect } from "@/lib/safe-redirect";
import { useRouter } from "next/navigation";
import { signIn } from "next-auth/react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Label } from "@/components/ui/label";
import { SCHOOL_SUSPENDED_CODE } from "@sms/types";

import { NumberInput } from "@/components/ui/number-input";
export function LoginForm({ next }: { next?: string | null }) {
  const router = useRouter();
  // Re-checked here with the SAME function the server used, because a client
  // can mount this component with anything. (It used to name a `safeNext`
  // helper that no longer exists — a comment asserting an agreement with code
  // that had moved.)
  const dest = safeRedirect(next);
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [code, setCode] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await signIn("credentials", { email, password, code, redirect: false });
    setBusy(false);
    if (res?.error) {
      // A SUSPENDED SCHOOL IS TOLD SO. It is the one refusal nobody here can
      // act on — no password, no code and no number of attempts will change it —
      // and the catch-all below sent those users to check their password.
      setError(
        res.code === SCHOOL_SUSPENDED_CODE
          ? "This school's access has been suspended by the platform, so nobody at the school can sign in. Nothing has been deleted — your records are as you left them. Please contact your provider to have access restored."
          : "Invalid email, password, or 2FA code. After 3 wrong attempts the account is locked for 15 minutes, longer each time it happens again; after 10, it stays locked until you reset your password (Forgot password) or the platform administrator unlocks it.",
      );
      return;
    }
    router.push(dest);
    router.refresh();
  };

  return (
    <form onSubmit={onSubmit} className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor="email">Email</Label>
        <Input
          id="email"
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="you@school.example"
          required
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="password">Password</Label>
        <PasswordInput
          id="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="code">2FA code <span className="font-normal text-muted-foreground">(if enabled)</span></Label>
        <NumberInput
          id="code"
          autoComplete="one-time-code"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          placeholder="123456"
        />
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
      <Button type="submit" className="w-full" disabled={busy}>
        {busy ? "Signing in…" : "Sign in"}
      </Button>
      <p className="text-center text-sm">
        <a href="/reset-password" className="text-primary underline-offset-2 hover:underline">
          Forgot your password?
        </a>
      </p>
    </form>
  );
}
