"use client";

// Error boundary for everything OUTSIDE the signed-in app (sign-in, the public
// school directory, /apply, /careers …). The signed-in app has its own,
// `app/(app)/error.tsx`, which says more because it knows the reader is staff
// or family looking at their school's data.

import * as React from "react";
import { Button } from "@/components/ui/button";
import { OopsScreen } from "@/components/shell/OopsScreen";

export default function PublicError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  React.useEffect(() => {
    console.error("page error", error.digest ?? error.message);
  }, [error]);

  return (
    <main className="force-light min-h-screen bg-background text-foreground">
      <OopsScreen actions={<Button onClick={reset}>Try again</Button>}>
        <p className="text-sm text-muted-foreground">Nothing you have saved is affected.</p>
        {error.digest ? (
          <p className="text-xs text-muted-foreground">
            Reference <span className="font-mono">{error.digest}</span> — quote this if you report it.
          </p>
        ) : null}
      </OopsScreen>
    </main>
  );
}
