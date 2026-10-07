"use client";

// Discipline Room UI. Anyone files a complaint against a student/teacher; staff
// (canManage) assign resolvers, add action notes, and record a resolution. Filers
// see only their own complaints. (Evidence upload is API-ready; the manage console
// shows assignees, notes, and the recorded resolution.)

import type { DisciplineComplaintDto, Serialized } from "@sms/types";
import * as React from "react";
import { FileAttach, openFile } from "@/components/ui/file-attach";
import { TargetPicker } from "./TargetPicker";
import { useRouter } from "next/navigation";
import { postSms, sendSms } from "@/components/game/play-ui";
import { usePaged, type Paged } from "@/lib/paged";
import { LoadMore } from "@/components/shell/LoadMore";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { personLabel } from "@/lib/people";

type Complaint = Serialized<DisciplineComplaintDto>;
type Person = { id: string; name: string; roles?: string[] };

const STATUS_VARIANT: Record<string, "secondary" | "outline" | "destructive"> = {
  OPEN: "secondary", IN_REVIEW: "secondary", RESOLVED: "outline", DISMISSED: "outline",
};

export function DisciplineRoom({
  page, staff, teachers, students, canManage, studentTotal, teacherTotal, userId,
}: {
  page: Paged<Complaint>; staff: Person[]; teachers: Person[]; students: Person[]; canManage: boolean;
  /** The reader — a case's RESOLVER may open its evidence, as a manager may. */
  userId: string;
  /** How many the caller may file against IN ALL. The seeds above are one page:
   *  a 1,200-pupil roll arrived as 500 names, A to K. */
  studentTotal: number; teacherTotal: number;
}) {
  const router = useRouter();
  const { items: complaints, hasMore, loading, loadMore } = usePaged<Complaint>(page, "discipline/complaints");
  const [msg, setMsg] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [subject, setSubject] = React.useState("");
  const [details, setDetails] = React.useState("");
  const [againstType, setAgainstType] = React.useState("STUDENT");
  // The "against" list follows the chosen type — students OR teachers, never mixed.
  const againstList = againstType === "STUDENT" ? students : teachers;
  const [against, setAgainst] = React.useState("");
  const [note, setNote] = React.useState<Record<string, string>>({});
  const [assignee, setAssignee] = React.useState<Record<string, string>>({});

  const run = async (fn: () => Promise<{ ok: boolean; status: number; error: string | null }>, ok: string) => {
    setBusy(true); setMsg(null);
    const res = await fn();
    setBusy(false);
    if (res.ok) { setMsg(ok); router.refresh(); } else setMsg(res.error ?? "Request failed.");
  };

  return (
    <div className="space-y-6">
      {msg && <p className="text-sm text-muted-foreground">{msg}</p>}

      <Card>
        <CardHeader><CardTitle className="text-base">File a complaint</CardTitle><CardDescription>Reviewed by staff. No automatic penalty is applied.</CardDescription></CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1.5 flex-1 min-w-60"><Label>Subject</Label><Input value={subject} onChange={(e) => setSubject(e.target.value)} /></div>
            <div className="space-y-1.5">
              <Label>Type</Label>
              <select aria-label="Against type"
                value={againstType}
                onChange={(e) => {
                  const t = e.target.value;
                  setAgainstType(t);
                  // Switching the type clears the choice rather than picking
                  // someone: a silently pre-selected name on a complaint form is
                  // how the wrong person gets reported.
                  setAgainst("");
                }}
                className="h-9 rounded-md border border-input bg-background px-3 text-sm"
              >
                <option value="STUDENT">Student</option><option value="TEACHER">Teacher</option>
              </select>
            </div>
            <div className="space-y-1.5">
              <Label>Against</Label>
              {/* TYPE TO FIND A PERSON, rather than enumerate the school. The
                  dropdown here held whatever the first request returned — 500
                  names out of 1,200 on a real roll, A to K — so 690 pupils
                  could not be named in a complaint at all and the form gave no
                  sign. A concern that cannot be filed is a concern that goes
                  unrecorded. */}
              <TargetPicker
                type={againstType === "TEACHER" ? "TEACHER" : "STUDENT"}
                value={against}
                onChange={setAgainst}
                seed={againstList}
                total={againstType === "TEACHER" ? teacherTotal : studentTotal}
              />
            </div>
          </div>
          <div className="space-y-1.5"><Label>Details</Label><Textarea value={details} onChange={(e) => setDetails(e.target.value)} rows={2} /></div>
          <Button disabled={busy || !subject || !against} onClick={() => run(() => postSms("discipline/complaints", { subject, details: details || undefined, againstId: against, againstType }), "Complaint filed.").then(() => { setSubject(""); setDetails(""); })}>Submit</Button>
        </CardContent>
      </Card>

      {complaints.length === 0 && <p className="text-sm text-muted-foreground">No complaints.</p>}

      {complaints.map((c) => (
        <Card key={c.id}>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">{c.subject} <Badge variant={STATUS_VARIANT[c.status] ?? "secondary"}>{c.status}</Badge></CardTitle>
            <CardDescription>Against {c.againstName} ({c.againstType.toLowerCase()}) · filed by {c.complainantName}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {c.details && <p className="text-sm">{c.details}</p>}
            {c.assignees.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                {c.assignees.map((a) => (
                  <Badge key={a.id} variant="outline" className="font-normal">
                    resolver: {a.assigneeName}
                    {/* Being a resolver is what lets a non-manager open this
                        case's EVIDENCE, so the wrong name here has to be
                        removable — it was not. */}
                    {canManage && (
                      <button
                        type="button"
                        aria-label={`Remove ${a.assigneeName} as resolver`}
                        title={`Remove ${a.assigneeName} as resolver`}
                        disabled={busy}
                        className="ml-1.5 text-muted-foreground hover:text-destructive disabled:opacity-50"
                        onClick={() =>
                          run(
                            () => sendSms("DELETE", `discipline/complaints/${c.id}/assign/${a.assigneeId}`),
                            "Resolver removed.",
                          )
                        }
                      >
                        ×
                      </button>
                    )}
                  </Badge>
                ))}
              </div>
            )}
            {/* EVIDENCE HAD NO DOOR. The API could take and serve it; this page
                only ever printed the file names, so a photo could neither be
                added nor opened. Managers attach (checked by the server: it
                arrived, it fits, it is a PDF / JPEG / PNG by its bytes);
                managers and the case's resolvers open — the server's rule. The
                filer still sees only that evidence exists, deliberately. */}
            <EvidencePanel
              complaint={c}
              canOpen={canManage || c.assignees.some((a) => a.assigneeId === userId)}
              canAttach={canManage && c.status !== "RESOLVED" && c.status !== "DISMISSED"}
              onChange={() => router.refresh()}
            />
            {c.entries.map((e) => <p key={e.id} className="text-sm"><span className="font-medium">{e.authorName}:</span> {e.body}</p>)}
            {c.resolution && <p className="text-sm rounded-md border border-border p-2"><span className="font-medium">Resolution:</span> {c.resolution}</p>}

            {canManage && c.status !== "RESOLVED" && c.status !== "DISMISSED" && (
              <div className="space-y-2 border-t border-border pt-2">
                <div className="flex flex-wrap items-end gap-2">
                  <div className="space-y-1.5">
                    <Label className="text-xs">Assign resolver</Label>
                    {/* Resolvers are staff — students never appear here. */}
                    <select aria-label="Assign to" value={assignee[c.id] ?? ""} onChange={(e) => setAssignee((m) => ({ ...m, [c.id]: e.target.value }))} className="h-9 rounded-md border border-input bg-background px-3 text-sm">
                      <option value="">Select…</option>
                      {staff.map((u) => <option key={u.id} value={u.id}>{personLabel(u)}</option>)}
                    </select>
                  </div>
                  <Button size="sm" variant="outline" disabled={busy || !assignee[c.id]} onClick={() => run(() => postSms(`discipline/complaints/${c.id}/assign`, { assigneeId: assignee[c.id] }), "Assigned.")}>Assign</Button>
                </div>
                <div className="flex gap-2">
                  <Input value={note[c.id] ?? ""} onChange={(e) => setNote((m) => ({ ...m, [c.id]: e.target.value }))} placeholder="Action note…" />
                  <Button size="sm" variant="outline" disabled={busy || !(note[c.id] ?? "").trim()} onClick={() => run(() => postSms(`discipline/complaints/${c.id}/entries`, { body: note[c.id] }), "Note added.").then(() => setNote((m) => ({ ...m, [c.id]: "" })))}>Add note</Button>
                </div>
                <div className="flex gap-2">
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => run(() => postSms(`discipline/complaints/${c.id}/resolve`, { status: "RESOLVED", resolution: note[c.id] || "Resolved after review" }), "Resolved.")}>Mark resolved</Button>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => run(() => postSms(`discipline/complaints/${c.id}/resolve`, { status: "DISMISSED", resolution: note[c.id] || "Dismissed" }), "Dismissed.")}>Dismiss</Button>
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      ))}

      <LoadMore hasMore={hasMore} loading={loading} onClick={loadMore} />
    </div>
  );
}

function EvidencePanel({
  complaint,
  canOpen,
  canAttach,
  onChange,
}: {
  complaint: Complaint;
  canOpen: boolean;
  canAttach: boolean;
  onChange: () => void;
}) {
  const [err, setErr] = React.useState<string | null>(null);
  if (complaint.evidence.length === 0 && !canAttach) return null;
  return (
    <div className="space-y-1.5">
      {complaint.evidence.length > 0 && (
        <ul className="space-y-1">
          {complaint.evidence.map((e) => (
            <li key={e.id} className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span>
                Evidence: <span className="font-medium text-foreground">{e.fileName}</span> · added by {e.uploadedByName}
              </span>
              {canOpen && (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-6 px-2 text-xs"
                  onClick={async () => {
                    setErr(null);
                    const failed = await openFile(`discipline/complaints/${complaint.id}/evidence/${e.id}`).catch(() => "Could not open the file.");
                    if (failed) setErr(failed);
                  }}
                >
                  Open
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canAttach && (
        <FileAttach
          presignPath={`discipline/complaints/${complaint.id}/evidence/presign`}
          confirmPath={`discipline/complaints/${complaint.id}/evidence/confirm`}
          label="Add evidence"
          onAttached={onChange}
        />
      )}
      {err && <p className="text-xs text-destructive">{err}</p>}
    </div>
  );
}
