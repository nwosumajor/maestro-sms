"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { readApiError } from "@/lib/api-error";

/** Match a settlement's unexplained lines again — after a payment the
 *  reconciliation sweep posted, or an approval that landed. Says what changed. */
export function SettlementRematchButton({ settlementId }: { settlementId: string }) {
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);
  const [note, setNote] = React.useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setNote(null);
    const res = await fetch(`/api/sms/fees/settlements/${settlementId}/rematch`, { method: "POST" });
    setBusy(false);
    if (!res.ok) return setNote(await readApiError(res));
    const r = (await res.json()) as { rematched: number; changed: number; casesOpened: number; casesClosed: number; awaitingConfirmation: number };
    const cases =
      (r.casesClosed || r.casesOpened ? ` ${r.casesClosed} case(s) closed, ${r.casesOpened} opened.` : "") +
      (r.awaitingConfirmation
        ? ` ${r.awaitingConfirmation} not-yet-settled payment(s) this file covers wait for a different fee approver (under Approvals).`
        : "");
    setNote(r.changed ? `${r.changed} of ${r.rematched} line(s) now match differently.${cases}` : `Checked ${r.rematched} line(s) — the ledger explains nothing new yet.`);
    router.refresh();
  };
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button size="sm" variant="outline" onClick={run} disabled={busy}>
        {busy ? "Matching…" : "Match again"}
      </Button>
      {note && <span className="text-sm text-muted-foreground">{note}</span>}
    </div>
  );
}
