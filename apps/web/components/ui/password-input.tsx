"use client";

// =============================================================================
// PasswordInput — a password field with a show/hide eye
// =============================================================================
// ONE component for every password on the platform, so each one can be checked
// before it is submitted: a mistyped new password otherwise only shows itself
// as a failed sign-in later. Masked by default — the reveal is the user's
// choice, per field, never remembered.
//
// The toggle is a real <button type="button">: reachable by keyboard, never
// submits the form, and tells a screen reader what it will do and whether the
// password is currently shown. `password-fields-have-an-eye.test.ts` fails the
// build on a bare `type="password"` anywhere else, so a new form gets this too.
// =============================================================================

import * as React from "react";
import { Eye, EyeOff } from "lucide-react";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";

export interface PasswordInputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "type"> {
  /** What the field holds, for the button's accessible name — "password" by
   *  default; the step-up dialog passes "code" when it asks for a 2FA code. */
  revealNoun?: string;
}

export const PasswordInput = React.forwardRef<HTMLInputElement, PasswordInputProps>(
  ({ className, revealNoun = "password", disabled, ...props }, ref) => {
    const [shown, setShown] = React.useState(false);
    const label = `${shown ? "Hide" : "Show"} ${revealNoun}`;
    return (
      <div className="relative">
        <Input
          ref={ref}
          type={shown ? "text" : "password"}
          // Room for the button, so a long password never runs under the eye.
          className={cn("pr-10", className)}
          disabled={disabled}
          {...props}
        />
        <button
          type="button"
          onClick={() => setShown((v) => !v)}
          aria-label={label}
          aria-pressed={shown}
          title={label}
          disabled={disabled}
          className="absolute inset-y-0 right-0 flex w-10 items-center justify-center rounded-r-lg text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 disabled:pointer-events-none disabled:opacity-50"
        >
          {shown ? <EyeOff className="h-4 w-4" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
        </button>
      </div>
    );
  },
);
PasswordInput.displayName = "PasswordInput";
