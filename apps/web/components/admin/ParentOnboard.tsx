"use client";

// Parent onboarding — ONE maker-checker process for one parent or a CSV.
// Staging creates nothing. A DIFFERENT person holding parent.import.approve
// (principal / school admin) opens the batch, sees every row — new account,
// which existing parent is reused (and their current children), or why a row
// will be refused — and approves; only then are accounts and links made, and
// the one-time passwords are shown to THEM, once. A guardian link is an access
// grant to a child's records, so no single member of staff can make one here.

import { BULK_IMPORT_MAX_ROWS, bulkImportTooLarge, personNameProblem, PERSON_NAME_RULE } from "@sms/types";
import type { ParentImportBatchDto, ParentImportRowPreview, IdNameDto, Serialized } from "@sms/types";
import * as React from "react";
import { useRouter } from "next/navigation";
import { sendSms } from "@/components/game/play-ui";
import { readApiError } from "@/lib/api-error";
import { readJson } from "@/lib/read-json";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { NameInput } from "@/components/ui/name-input";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { saveBlob } from "@/lib/save-blob";

type Batch = Serialized<ParentImportBatchDto>;
type Student = Serialized<IdNameDto>;
type Cred = { name: string; email: string; tempPassword: string };

const COLS = ["name", "contactEmail", "phone", "studentAdmissionNumbers", "studentEmails", "relationship"] as const;

function parseCsv(text: string): Record<string, string>[] {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return [];
  const headers = lines[0].split(",").map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const cells = line.split(",").map((c) => c.trim());
    const row: Record<string, string> = {};
    headers.forEach((h, i) => { if (cells[i]) row[h] = cells[i]; });
    return row;
  });
}

function credsCsv(creds: Cred[]): string {
  const cell = (v: string) => {
    let t = v;
    if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`; // formula-injection guard
    return `"${t.replace(/"/g, '""')}"`;
  };
  return ["name,signInId,temporaryPassword", ...creds.map((c) => [c.name, c.email, c.tempPassword].map(cell).join(","))].join("\n");
}

function download(name: string, text: string) {
  saveBlob(new Blob([text], { type: "text/csv" }), name);
}

function AccountCell({ a }: { a: ParentImportRowPreview["account"] }) {
  if (a.kind === "NEW") return <Badge variant="outline">new account</Badge>;
  if (a.kind === "REFUSED") return <span className="text-rose-600 dark:text-rose-400">refused — {a.reason}</span>;
  return (
    <span>
      reuses <strong>{a.name}</strong> ({a.signInId})
      {a.currentChildren.length > 0 ? ` — already guardian of ${a.currentChildren.join(", ")}` : " — no children linked yet"}
    </span>
  );
}


/** Say which rows hold a name the server will refuse — BEFORE the upload, naming
 *  the row, rather than one "Bad request" for the whole file. */
function badNameRows(parsed: Record<string, string>[]): string | null {
  const bad = parsed
    .map((r, i) => ({ name: r.name ?? "", row: i + 1 }))
    .filter((x) => x.name && personNameProblem(x.name));
  if (bad.length === 0) return null;
  const shown = bad.slice(0, 5).map((x) => `row ${x.row} ("${x.name}")`).join(", ");
  const more = bad.length > 5 ? ` and ${bad.length - 5} more` : "";
  return `${bad.length} name(s) need fixing: ${shown}${more}. ${PERSON_NAME_RULE}`;
}

export function ParentOnboard({
  batches,
  students,
  currentUserId,
  canStage,
  canApprove,
}: {
  batches: Batch[];
  students: Student[];
  currentUserId: string;
  canStage: boolean;
  canApprove: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<string | null>(null);
  const [creds, setCreds] = React.useState<Cred[] | null>(null);

  // --- single ---
  const [single, setSingle] = React.useState({ name: "", email: "", phone: "", relationship: "" });
  const [picked, setPicked] = React.useState<Set<string>>(new Set());
  const togglePick = (id: string) =>
    setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const createSingle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!single.name.trim() || !single.email.trim()) { setMsg("Name and email are required."); return; }
    setBusy(true); setMsg(null); setCreds(null);
    const res = await sendSms("POST", "admin/parents", {
      name: single.name.trim(), email: single.email.trim(), phone: single.phone.trim() || null,
      studentIds: [...picked], relationship: single.relationship.trim() || null,
    });
    setBusy(false);
    if (res.ok) {
      // STAGED, not created: nothing exists until a different person approves.
      setMsg(`${single.name.trim()} is waiting for approval by a principal or school admin (not you). No account or link exists until then, and the sign-in slip is shown to whoever approves.`);
      setSingle({ name: "", email: "", phone: "", relationship: "" }); setPicked(new Set());
      router.refresh();
    } else setMsg(res.error ?? "Request failed.");
  };

  // --- bulk ---
  const [csv, setCsv] = React.useState(`${COLS.join(",")}\nGrace Bassey,grace@example.com,08010000000,ADM-001;ADM-014,,Mother`);
  const downloadTemplate = async () => {
    const res = await fetch("/api/sms/admin/parents/import/template");
    if (!res.ok) { setMsg(`Template download failed (${res.status}).`); return; }
    download("parent-import-template.csv", await res.text());
  };
  const onFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => { setCsv(String(reader.result ?? "")); setMsg(`Loaded ${file.name} — review, then "Stage import".`); };
    reader.readAsText(file);
    e.target.value = "";
  };
  const stage = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseCsv(csv);
    const nameProblem = badNameRows(parsed);
    if (nameProblem) { setMsg(nameProblem); return; }
    const rows = parsed.filter((r) => r.name && r.contactEmail).map((r) => ({
      // contactEmail = the guardian's REAL address; their sign-in ID is generated.
      name: r.name, contactEmail: r.contactEmail, phone: r.phone || null,
      studentAdmissionNumbers: r.studentAdmissionNumbers || null,
      studentEmails: r.studentEmails || null,
      relationship: r.relationship || null,
    }));
    if (rows.length === 0) { setMsg("No valid rows — each guardian needs a name and a contact email."); return; }
    // Same bound and the same sentence as the pupil import — see BULK_IMPORT_MAX_ROWS.
    if (rows.length > BULK_IMPORT_MAX_ROWS) { setMsg(bulkImportTooLarge("parent", rows.length)); return; }
    setBusy(true); setMsg(null);
    const res = await sendSms("POST", "admin/parents/import", { rows });
    setBusy(false);
    if (res.ok) {
      const b = res.data as Batch;
      setMsg(`Staged ${b.summary?.total ?? rows.length} rows (${b.summary?.newCount ?? "?"} new, ${b.summary?.duplicateCount ?? "?"} existing). Awaiting a different admin's approval.`);
      router.refresh();
    } else setMsg(res.error ?? `Failed to stage (${res.status}).`);
  };
  // --- review (the checker must SEE the rows before deciding) ---
  const [review, setReview] = React.useState<{ id: string; rows: ParentImportRowPreview[] } | null>(null);
  const [rowErrors, setRowErrors] = React.useState<string[]>([]);
  const openReview = async (id: string) => {
    setBusy(true); setMsg(null);
    const res = await fetch(`/api/sms/admin/parents/import/${id}`);
    setBusy(false);
    if (!res.ok) { setMsg(await readApiError(res)); return; }
    const b = await readJson<Batch>(res);
    setReview({ id, rows: b?.preview ?? [] });
  };
  const decide = async (id: string, action: "approve" | "reject") => {
    setBusy(true); setMsg(null); setRowErrors([]);
    const res = await sendSms("POST", `admin/parents/import/${id}/${action}`, {});
    setBusy(false);
    if (res.ok) {
      const b = res.data as Batch;
      if (action === "approve") {
        setCreds(b.credentials ?? null);
        setRowErrors(b.rowErrors ?? []);
        setMsg(`Approved — created ${b.summary?.created ?? 0}, reused ${b.summary?.reused ?? 0}, linked ${b.summary?.linked ?? 0}${b.summary?.unmatchedStudents ? `, ${b.summary.unmatchedStudents} child ref(s) unmatched` : ""}${b.summary?.errors ? `, ${b.summary.errors} row(s) NOT applied (listed below)` : ""}.`);
      } else setMsg(b.uploadedById === currentUserId ? "Batch withdrawn." : "Batch rejected.");
      setReview(null);
      router.refresh();
    } else setMsg(res.error ?? "Request failed.");
  };

  const pending = batches.filter((b) => b.status === "PENDING");

  return (
    <div className="space-y-4">
      {/* Single */}
      {canStage && (
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Add one parent</CardTitle>
          <CardDescription>
            Sends one parent for <strong>approval</strong> by a principal or school admin other than you. Nothing is
            created until then; the approver sees the row, and receives the sign-in slip. An address that belongs to a
            member of staff, or to you, is refused.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={createSingle} className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1.5"><Label htmlFor="p-name">Full name</Label><NameInput id="p-name" value={single.name} onChange={(e) => setSingle({ ...single, name: e.target.value })} required /></div>
              <div className="space-y-1.5"><Label htmlFor="p-email">Email</Label><Input id="p-email" type="email" value={single.email} onChange={(e) => setSingle({ ...single, email: e.target.value })} required /></div>
              <div className="space-y-1.5"><Label htmlFor="p-phone">Phone</Label><Input id="p-phone" value={single.phone} onChange={(e) => setSingle({ ...single, phone: e.target.value })} /></div>
              <div className="space-y-1.5"><Label htmlFor="p-rel">Relationship</Label><Input id="p-rel" value={single.relationship} onChange={(e) => setSingle({ ...single, relationship: e.target.value })} placeholder="Mother / Father / Guardian" /></div>
            </div>
            <div className="space-y-1.5">
              <Label>Link children ({picked.size} selected)</Label>
              {students.length === 0 ? (
                <p className="text-xs text-muted-foreground">No students to link yet.</p>
              ) : (
                <div className="max-h-40 overflow-y-auto rounded-md border border-border p-2">
                  <div className="grid gap-1 sm:grid-cols-2 lg:grid-cols-3">
                    {students.map((s) => (
                      <label key={s.id} className="flex items-center gap-2 text-sm">
                        <input type="checkbox" checked={picked.has(s.id)} onChange={() => togglePick(s.id)} className="accent-[hsl(var(--primary))]" />
                        <span className="truncate">{s.name}</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <Button type="submit" disabled={busy}>{busy ? "Sending…" : "Send for approval"}</Button>
          </form>
        </CardContent>
      </Card>
      )}

      {/* One-time credentials */}
      {creds && creds.length > 0 && (
        <Card className="border-primary/40">
          <CardHeader>
            <CardTitle className="text-base">Parent sign-in slips — save these NOW</CardTitle>
            <CardDescription>Each new parent got a unique temporary password, shown ONLY once. They must change it at first sign-in.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            <div className="flex gap-2">
              <Button size="sm" onClick={() => download("parent-login-slips.csv", credsCsv(creds))}>Download login slips (CSV)</Button>
              <Button size="sm" variant="ghost" onClick={() => setCreds(null)}>Dismiss</Button>
            </div>
            <div className="max-h-48 overflow-y-auto rounded-md border border-border">
              <table className="w-full text-xs">
                <thead><tr className="border-b border-border text-left text-muted-foreground">
                  <th className="px-2 py-1 font-medium">Name</th><th className="px-2 py-1 font-medium">Email</th><th className="px-2 py-1 font-medium">Temporary password</th>
                </tr></thead>
                <tbody>
                  {creds.map((c) => (
                    <tr key={c.email} className="border-b border-border/50 last:border-0">
                      <td className="px-2 py-1">{c.name}</td><td className="px-2 py-1">{c.email}</td><td className="px-2 py-1 font-mono">{c.tempPassword}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Bulk */}
      {canStage && (
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Bulk upload parents</CardTitle>
          <CardDescription>
            Download the template, list children by admission number (or email), semicolon-separated. Nothing is created
            until a principal or school admin <strong>other than you</strong> reviews each row and approves (maker-checker).
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="outline" onClick={downloadTemplate}>Download CSV template</Button>
            <Label htmlFor="parent-file" className="inline-flex h-8 cursor-pointer items-center rounded-md border border-input bg-card px-3 text-xs font-medium hover:bg-accent">Upload filled template (.csv)</Label>
            <input id="parent-file" type="file" accept=".csv,text/csv" className="sr-only" onChange={onFile} />
          </div>
          <form onSubmit={stage} className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="parent-csv">CSV (header row required)</Label>
              <Textarea id="parent-csv" value={csv} onChange={(e) => setCsv(e.target.value)} rows={6} className="font-mono text-xs" />
            </div>
            <Button type="submit" disabled={busy}>{busy ? "Staging…" : "Stage import"}</Button>
          </form>
        </CardContent>
      </Card>
      )}

      {/* Batches */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Import batches ({pending.length} pending)</CardTitle>
          <CardDescription>
            {canApprove
              ? "Review a batch to see every row before approving. You can't approve a batch you staged yourself."
              : "A principal or school admin approves these. You may withdraw a batch you staged."}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {batches.length === 0 && <p className="text-sm text-muted-foreground">No batches yet.</p>}
          {batches.map((b) => {
            const mine = b.uploadedById === currentUserId;
            return (
              <div key={b.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
                <div>
                  <p className="text-sm font-medium">
                    {b.rowCount} rows{" "}
                    <Badge variant={b.status === "APPROVED" ? "secondary" : b.status === "REJECTED" ? "destructive" : "outline"}>{b.status.toLowerCase()}</Badge>
                    <span className="ml-2 text-xs text-muted-foreground">
                      {mine ? "(staged by you)" : b.uploadedByName ? `staged by ${b.uploadedByName}` : ""}
                    </span>
                  </p>
                  {b.summary && (
                    <p className="text-xs text-muted-foreground">
                      {b.status === "APPROVED"
                        ? `created ${b.summary.created ?? 0}, reused ${b.summary.reused ?? 0}, linked ${b.summary.linked ?? 0}${b.summary.errors ? `, ${b.summary.errors} not applied` : ""}`
                        : `${b.summary.newCount} new, ${b.summary.duplicateCount} matching an existing address`}
                    </p>
                  )}
                </div>
                {b.status === "PENDING" && (
                  <div className="flex gap-1.5">
                    {canApprove && !mine && (
                      <Button size="sm" variant="outline" className="h-7" disabled={busy} onClick={() => openReview(b.id)}>Review rows</Button>
                    )}
                    {canApprove && !mine && review?.id === b.id && (
                      <Button size="sm" className="h-7" disabled={busy} onClick={() => decide(b.id, "approve")}>Approve</Button>
                    )}
                    {(canApprove || mine) && (
                      <Button size="sm" variant="ghost" className="h-7" disabled={busy} onClick={() => decide(b.id, "reject")}>
                        {mine ? "Withdraw" : "Reject"}
                      </Button>
                    )}
                  </div>
                )}
                {review?.id === b.id && (
                  <div className="w-full overflow-x-auto rounded-md border border-border">
                    <table className="w-full text-xs">
                      <thead><tr className="border-b border-border text-left text-muted-foreground">
                        <th className="px-2 py-1 font-medium">Guardian</th>
                        <th className="px-2 py-1 font-medium">Contact email</th>
                        <th className="px-2 py-1 font-medium">Account</th>
                        <th className="px-2 py-1 font-medium">Children</th>
                      </tr></thead>
                      <tbody>
                        {review.rows.map((r, i) => (
                          <tr key={i} className="border-b border-border/50 align-top last:border-0">
                            <td className="px-2 py-1">{r.name}{r.relationship ? ` (${r.relationship})` : ""}</td>
                            <td className="px-2 py-1">{r.contactEmail}</td>
                            <td className="px-2 py-1"><AccountCell a={r.account} /></td>
                            <td className="px-2 py-1">
                              {r.children.length === 0
                                ? <span className="text-muted-foreground">none</span>
                                : r.children.map((c, j) => (
                                    <div key={j}>
                                      {c.studentName ?? <span className="text-rose-600 dark:text-rose-400">no pupil matches</span>}
                                      <span className="text-muted-foreground"> · {c.ref}</span>
                                    </div>
                                  ))}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            );
          })}
        </CardContent>
      </Card>

      {rowErrors.length > 0 && (
        <Card className="border-rose-500/40">
          <CardHeader>
            <CardTitle className="text-base">Rows NOT applied ({rowErrors.length})</CardTitle>
            <CardDescription>Nothing was created or linked for these. Correct them and stage them again.</CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="list-disc space-y-1 pl-5 text-sm">{rowErrors.map((e, i) => <li key={i}>{e}</li>)}</ul>
          </CardContent>
        </Card>
      )}

      {msg && <p className="rounded-md bg-muted px-3 py-2 text-sm">{msg}</p>}
    </div>
  );
}
