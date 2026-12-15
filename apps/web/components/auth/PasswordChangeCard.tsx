"use client";

import * as React from "react";
import { PageHeader } from "@/components/shell/PageHeader";
import { ChangePasswordForm } from "@/components/auth/ChangePasswordForm";

export type PasswordReason = "FIRST_SIGN_IN" | "EXPIRED" | "CHOSEN";

const COPY: Record<PasswordReason, { title: string; lead: string }> = {
  // A temporary password (an invite, an import, an administrator's reset) is
  // not an expired one: telling someone signing in for the first time that
  // "passwords must be reset every 30 days" is untrue and alarming.
  FIRST_SIGN_IN: {
    title: "Set your own password",
    lead: "You signed in with a temporary password. Choose your own to continue — at least 8 characters, and different from the temporary one.",
  },
  EXPIRED: {
    title: "Your password has expired",
    lead: "For security, passwords must be changed every 30 days. Set a new one to continue.",
  },
  CHOSEN: {
    title: "Change your password",
    lead: "Choose a new password (at least 8 characters, different from your current one).",
  },
};

/**
 * The heading AND the form, in one place, so the heading follows the outcome:
 * it used to stay "Your password has expired" above the form's own "Password
 * changed" — the success was announced under a headline saying the opposite.
 */
export function PasswordChangeCard({ reason }: { reason: PasswordReason }) {
  const [done, setDone] = React.useState(false);
  const copy = COPY[reason];
  return (
    <>
      <PageHeader title={<>{done ? "Password changed successfully" : copy.title}</>} />
      {!done && <p className="mt-1.5 text-sm text-muted-foreground">{copy.lead}</p>}
      <div className="mt-7">
        <ChangePasswordForm onDone={() => setDone(true)} />
      </div>
    </>
  );
}
