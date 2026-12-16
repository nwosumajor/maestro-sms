"use client";

// The header's Sign out. A CLIENT step (it was a server action) because signing
// out must first forget, on THIS device, the lists fetched for offline use — a
// class roll, the scan desk's members — and only the browser can reach them.
// Recorded work waiting to sync is kept; it is sent once its owner is back.
import { signOut } from "next-auth/react";
import { forgetOfflineLists } from "@/lib/offline/cache";

export function HeaderSignOut({ label = "Sign out", variant = "button" }: { label?: string; variant?: "button" | "link" } = {}) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={() => {
        void forgetOfflineLists()
          .then(() => signOut({ redirect: false }))
          .finally(() => {
            window.location.href = "/login";
          });
      }}
      className={
        variant === "link"
          ? "text-xs font-medium text-muted-foreground hover:text-foreground"
          : "rounded-lg border border-input bg-card px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      }
    >
      {label}
    </button>
  );
}
