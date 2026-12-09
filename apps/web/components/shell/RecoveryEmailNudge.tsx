"use client";

// A one-line reminder for anybody the school cannot reach by email: their
// sign-in ID is not a mailbox and no real address is on file, so notices are
// in-app only and a forgotten password cannot be reset. Asked
// ONCE per browser session (the answer is kept in sessionStorage), dismissable,
// never blocking — a lock-out is a future risk, not a reason to stop work.
// Not shown on /account, where the card itself says it.

import * as React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { RecoveryEmailStatusDto, Serialized } from "@sms/types";
import { readJson } from "@/lib/read-json";

const KEY = "maestro.recovery-nudge";

function remembered(): string | null {
  try {
    return window.sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
}
function remember(v: "ok" | "dismissed" | "missing") {
  try {
    window.sessionStorage.setItem(KEY, v);
  } catch {
    /* storage blocked: the reminder simply asks again next page */
  }
}

export function RecoveryEmailNudge() {
  const pathname = usePathname();
  const [show, setShow] = React.useState(false);

  React.useEffect(() => {
    const known = remembered();
    if (known === "ok" || known === "dismissed") return;
    if (known === "missing") {
      setShow(true);
      return;
    }
    let cancelled = false;
    (async () => {
      const res = await fetch("/api/sms/security/recovery-email").catch(() => null);
      if (!res || !res.ok) return; // could not ask: say nothing rather than guess
      const s = await readJson<Serialized<RecoveryEmailStatusDto>>(res);
      if (cancelled || !s) return;
      const missing = s.needed && (!s.resetGoesTo || !s.noticesGoTo);
      remember(missing ? "missing" : "ok");
      setShow(missing);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (!show || pathname === "/account") return null;
  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/50 bg-amber-500/10 px-4 py-2 text-sm">
      <span>
        <strong>Add your email address.</strong> Without one, school notices cannot reach you by email and a
        forgotten password cannot be reset.
      </span>
      <span className="flex items-center gap-3">
        <Link href="/account#recovery-email" className="font-medium text-primary hover:underline">Add it now</Link>
        <button
          type="button"
          className="text-muted-foreground hover:underline"
          onClick={() => {
            remember("dismissed");
            setShow(false);
          }}
        >
          Not now
        </button>
      </span>
    </div>
  );
}
