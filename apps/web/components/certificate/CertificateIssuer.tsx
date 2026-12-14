"use client";

// Certificate / ID-card issuer. Staff pick a person + type and download the
// generated PDF (the POST streams a PDF, so we fetch as a blob and save it).

import { validChoice } from "@/lib/use-choice";
import * as React from "react";

import { useFormat } from "@/components/shell/RegionProvider";
// /certificates/history/:subjectId existed with no screen, so a clerk could
// issue a duplicate certificate to the same pupil with nothing to warn them.
type Issued = { id: string; type: string; title: string | null; serial: string; issuedAt: string };
import { StudentPicker } from "@/components/people/StudentPicker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { readApiError } from "@/lib/api-error";
import { personLabel } from "@/lib/people";
import { saveBlob } from "@/lib/save-blob";

type Person = { id: string; name: string; roles?: string[] };

export function CertificateIssuer({ staff, students = [] }: { staff: Person[]; students?: Person[] }) {
  // Dates follow the SCHOOL's calendar, not the browser's.
  const { shortDate } = useFormat();
  const [type, setType] = React.useState("ID_CARD");
  // Categorised person picker: choose Student or Staff, then a name from ONLY
  // that list (defaults to students — the overwhelmingly common case).
  const [category, setCategory] = React.useState<"STUDENT" | "STAFF">("STUDENT");
  const people = category === "STUDENT" ? students : staff;
  // A pupil is SEARCHED and chosen (never pre-filled — a default is how an ID
  // card is printed for the wrong child); a member of staff comes from a short
  // list, so that choice is re-checked against the list (validChoice).
  const [subjectHeld, setSubjectId] = React.useState("");
  const subjectId = category === "STAFF" ? validChoice(subjectHeld, staff.map((u) => u.id)) : subjectHeld;
  const [history, setHistory] = React.useState<Issued[]>([]);
  React.useEffect(() => {
    if (!subjectId) return void setHistory([]);
    let live = true;
    void (async () => {
      const r = await fetch(`/api/sms/certificates/history/${subjectId}`);
      if (live && r.ok) setHistory((await r.json()) as Issued[]);
    })();
    return () => {
      live = false;
    };
  }, [subjectId]);
  const [title, setTitle] = React.useState("");
  const [body, setBody] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<string | null>(null);

  const download = (blob: Blob, name: string) => {
    saveBlob(blob, name);
  };

  const issue = async () => {
    setBusy(true);
    setMsg(null);
    const res = await fetch("/api/sms/certificates/issue", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type, subjectId, title: title || undefined, body: body || undefined }),
    });
    setBusy(false);
    if (!res.ok) { setMsg(await readApiError(res)); return; }
    download(await res.blob(), `${type.toLowerCase()}.pdf`);
    setMsg("Issued — PDF downloaded.");
  };

  /**
   * REPRINT A NAMED CERTIFICATE — the one thing this screen could not do.
   *
   * Pressing Issue again was the only way to get another copy, and it had two
   * outcomes and no third: with the title still filled in it minted a SECOND
   * registry row for one physical award, and with the boxes cleared it printed
   * a generic document under the existing serial. Naming the certificate prints
   * the words that were registered against that serial, and adds no row.
   */
  const reprint = async (h: Issued) => {
    setBusy(true);
    setMsg(null);
    const res = await fetch("/api/sms/certificates/issue", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: h.type, subjectId, certificateId: h.id }),
    });
    setBusy(false);
    if (!res.ok) { setMsg(await readApiError(res)); return; }
    download(await res.blob(), `${h.serial}.pdf`);
    setMsg(`Reprinted ${h.serial} — same certificate, same serial. Nothing new was issued.`);
  };

  return (
    <Card>
      <CardHeader><CardTitle className="text-base">Issue a certificate or ID card</CardTitle></CardHeader>
      <CardContent className="space-y-3">
        {msg && <p className="text-sm text-muted-foreground">{msg}</p>}
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1.5">
            <Label>Type</Label>
            <select aria-label="Type" value={type} onChange={(e) => setType(e.target.value)} className="h-9 rounded-md border border-input bg-background px-3 text-sm">
              <option value="ID_CARD">ID card</option>
              <option value="COMPLETION">Completion certificate</option>
              <option value="PARTICIPATION">Participation</option>
              <option value="MERIT">Merit award</option>
            </select>
          </div>
          <div className="space-y-1.5">
            <Label>For</Label>
            <select aria-label="Category"
              value={category}
              onChange={(e) => {
                const c = e.target.value as "STUDENT" | "STAFF";
                setCategory(c);
                setSubjectId("");
              }}
              className="h-9 rounded-md border border-input bg-background px-3 text-sm"
            >
              <option value="STUDENT">Student</option>
              <option value="STAFF">Staff</option>
            </select>
          </div>
          <div className="space-y-1.5">
            <Label>Person</Label>
            {/* Students are searched (the roster no longer arrives whole); staff is a
                short list, so it stays a plain select. */}
            {category === "STUDENT" ? (
              <StudentPicker value={subjectId} onChange={setSubjectId} seed={students} />
            ) : (
              <select aria-label="Subject" value={subjectId} onChange={(e) => setSubjectId(e.target.value)} className="h-9 rounded-md border border-input bg-background px-3 text-sm">
                {people.map((u) => <option key={u.id} value={u.id}>{personLabel(u)}</option>)}
              </select>
            )}
          </div>
          <Button disabled={busy || !subjectId} onClick={issue}>{busy ? "Generating…" : "Generate PDF"}</Button>
        </div>
        {type !== "ID_CARD" && (
          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1.5"><Label>Title (optional)</Label><Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Certificate of Completion" /></div>
            <div className="space-y-1.5 flex-1 min-w-60"><Label>Body (optional)</Label><Input value={body} onChange={(e) => setBody(e.target.value)} placeholder="has successfully completed…" /></div>
          </div>
        )}

        {/* Already issued to this person. Shown BEFORE the issue button is
            pressed, because the point is to prevent the duplicate, not to
            explain it afterwards. */}
        {history.length > 0 && (
          <div className="mt-3 rounded-md border border-border bg-muted/40 p-2">
            <div className="mb-1 text-xs font-medium">
              Already issued to this person ({history.length})
            </div>
            <ul className="space-y-1">
              {history.slice(0, 6).map((h) => (
                <li key={h.id} className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span>
                    {h.title || h.type} · {h.serial} · {shortDate(h.issuedAt)}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-xs"
                    disabled={busy}
                    onClick={() => void reprint(h)}
                  >
                    Reprint
                  </Button>
                </li>
              ))}
            </ul>
            <p className="mt-1 text-[11px] text-muted-foreground">
              Reprint gives another copy of that exact certificate — the same wording, serial and issue date. Use
              Issue above only for a NEW award.
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
