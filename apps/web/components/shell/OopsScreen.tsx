// =============================================================================
// "Oooppsie!" — the one look for every error screen the APP renders
// =============================================================================
// Used by the signed-in boundary (`app/(app)/error.tsx`) and the public one
// (`app/error.tsx`). When the app itself is DOWN, nginx serves a static twin of
// this screen (`infrastructure/server/maintenance/oops.html`), so the reader
// sees the same page whichever half failed. `app/global-error.tsx` cannot use
// this component (it replaces the root layout, stylesheet included) and draws
// the same thing with inline styles. Keep the three in step.
// =============================================================================

import * as React from "react";

export function OopsScreen({
  code,
  lead = "Unexpected error has occurred.",
  children,
  actions,
}: {
  /** An HTTP status to show beside the label, e.g. 404. */
  code?: number;
  lead?: string;
  children?: React.ReactNode;
  actions: React.ReactNode;
}) {
  return (
    <div className="mx-auto max-w-xl space-y-4 px-4 py-16 text-center">
      <p className="text-base font-bold tracking-[0.3em] text-brand2 sm:text-lg">ERROR{code ? ` ${code}` : ""}</p>
      <h1 className="break-words font-display text-6xl font-bold leading-none tracking-tight text-primary sm:text-8xl">
        Oooppsie!
      </h1>
      <p className="text-lg">{lead}</p>
      {children}
      <div className="flex flex-wrap justify-center gap-2 pt-2">{actions}</div>
    </div>
  );
}
