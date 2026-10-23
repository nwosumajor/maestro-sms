"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { SETTLEMENT_CSV_TEMPLATE, SETTLEMENT_PROVIDERS, parseSettlementCsv, type SettlementImportResultDto } from "@sms/types";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { readApiError } from "@/lib/api-error";
import { saveBlob } from "@/lib/save-blob";

/**
 * Import a settlement file in the platform's template (stage 7c). The file is
 * checked HERE with the same parser the API uses, so a bad line is named before
 * anything is sent — and the API checks it again, because the browser is not a
 * gate. A file with any bad line is imported not at all. The same file twice is
 * the first import; a settlement already held is skipped and named.
 */
export function SettlementImportForm() {
  const router = useRouter();
  const [provider, setProvider] = React.useState<string>("PAYSTACK");
  const [file, setFile] = React.useState<{ name: string; text: string } | null>(null);
  const [problems, setProblems] = React.useState<Array<{ line: number; message: string }>>([]);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [result, setResult] = React.useState<SettlementImportResultDto | null>(null);

  const pick = async (f: File | undefined) => {
    setError(null);
    setResult(null);
    if (!f) return setFile(null);
    if (f.size > 3 * 1024 * 1024) {
      setFile(null);
      return setError("The file is larger than 3 MB — split it.");
    }
    const text = await f.text();
    setFile({ name: f.name, text });
    setProblems(parseSettlementCsv(text).errors);
  };

  const template = () => {
    saveBlob(new Blob([SETTLEMENT_CSV_TEMPLATE], { type: "text/csv" }), "settlement-template.csv");
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file || problems.length) return;
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/sms/fees/settlements/import?provider=${encodeURIComponent(provider)}&fileName=${encodeURIComponent(file.name)}`, {
      method: "POST",
      headers: { "Content-Type": "text/csv" },
      body: file.text,
    });
    setBusy(false);
    if (!res.ok) return setError(await readApiError(res));
    setResult((await res.json()) as SettlementImportResultDto);
    setFile(null);
    router.refresh();
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="st-provider">Provider</Label>
          <select id="st-provider" value={provider} onChange={(e) => setProvider(e.target.value)} className="h-9 rounded-md border border-input bg-background px-2 text-sm">
            {SETTLEMENT_PROVIDERS.map((p) => (
              <option key={p} value={p}>
                {p.replace(/_/g, " ").toLowerCase()}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="st-file">Settlement file (CSV)</Label>
          <input id="st-file" type="file" accept=".csv,text/csv" onChange={(e) => void pick(e.target.files?.[0])} className="block text-sm" />
        </div>
        <Button type="submit" variant="outline" disabled={busy || !file || problems.length > 0}>
          {busy ? "Importing…" : "Import"}
        </Button>
        <button type="button" onClick={template} className="text-sm text-primary hover:underline">
          Download the template
        </button>
      </div>
      {problems.length > 0 && (
        <div className="space-y-1 text-sm text-destructive">
          <p>Nothing will be imported until these lines are fixed:</p>
          <ul className="list-disc pl-5">
            {problems.slice(0, 20).map((p) => (
              <li key={`${p.line}-${p.message}`}>
                Line {p.line}: {p.message}
              </li>
            ))}
            {problems.length > 20 && <li>…and {problems.length - 20} more.</li>}
          </ul>
        </div>
      )}
      {error && <p className="text-sm text-destructive">{error}</p>}
      {result && (
        <p className="text-sm text-emerald-700 dark:text-emerald-400">
          {result.alreadyImported
            ? "That file was imported before — nothing was done again."
            : `Imported ${result.settlementsCreated} settlement(s), ${result.linesImported} line(s).`}
          {result.settlementsSkipped.length > 0 && ` Already held, skipped: ${result.settlementsSkipped.join(", ")}.`}{" "}
          {Object.entries(result.matchCounts)
            .map(([k, v]) => `${v} ${k.toLowerCase().replace(/_/g, " ")}`)
            .join(" · ")}
          {result.casesOpened > 0 && (
            <>
              {" "}— {result.casesOpened} reconciliation case(s) to give an owner under{" "}
              <Link href="/fees/reconciliation" className="underline">Reconciliation</Link>.
            </>
          )}
        </p>
      )}
      {/* A FILE does not close "not yet settled" cases on its own word: they wait
          for a second fee approver. Said in full — including when there is none. */}
      {result?.confirmationNote && (
        <p className="text-sm text-muted-foreground">
          {result.confirmationNote}{" "}
          {result.awaitingConfirmation > 0 && (
            <Link href="/workflows" className="underline">Approvals</Link>
          )}
        </p>
      )}
    </form>
  );
}
