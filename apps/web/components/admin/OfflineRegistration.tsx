"use client";

// =============================================================================
// Register pupils one at a time — with or without a connection.
// =============================================================================
// Registration day is exactly when a school's connection is busiest or gone.
// Staff type each pupil here; every row is kept ON THIS DEVICE as it is added
// (a draft that survives a closed tab or a sign-out, shown only to whoever
// typed it). "Submit for approval" sends the list as ONE import batch — the
// same path as an uploaded spreadsheet: staged, nothing created until a
// DIFFERENT administrator approves, matched on admission number so a resend can
// never create a pupil twice. With no connection the batch waits in the outbox
// and goes when the connection returns.
// The fields are SIS_IMPORT_COLUMNS — the one definition the template, the
// boundary schema and the service share — so a new column appears here too.
// =============================================================================

import * as React from "react";
import { BULK_IMPORT_MAX_ROWS, SIS_IMPORT_COLUMNS, personNameProblem } from "@sms/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useOffline } from "@/components/offline/OfflineProvider";
import { deviceStore } from "@/lib/offline/store";

type Row = Record<string, string>;
const DRAFT_KEY = "sis-registration";
const blank = (): Row => Object.fromEntries(SIS_IMPORT_COLUMNS.map((c) => [c.key, ""]));

export function OfflineRegistration() {
  const offline = useOffline();
  const userId = offline?.userId ?? "";
  const [rows, setRows] = React.useState<Row[]>([]);
  const [form, setForm] = React.useState<Row>(blank);
  const [msg, setMsg] = React.useState<string | null>(null);
  const [loaded, setLoaded] = React.useState(false);

  // The draft belongs to whoever typed it; anybody else signing in sees none.
  React.useEffect(() => {
    if (!userId) return;
    void deviceStore()
      .draftGet<Row[]>(DRAFT_KEY)
      .then((d) => setRows(d && d.userId === userId ? d.data : []))
      .catch(() => setRows([]))
      .finally(() => setLoaded(true));
  }, [userId]);

  const keep = async (next: Row[]) => {
    setRows(next);
    try {
      if (next.length === 0) await deviceStore().draftDelete(DRAFT_KEY);
      else await deviceStore().draftPut({ key: DRAFT_KEY, userId, savedAt: Date.now(), data: next });
    } catch {
      setMsg("This device could not store the list — keep the page open until you submit.");
    }
  };

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = (form.name ?? "").trim();
    if (!name) return setMsg("A full name is needed.");
    // The server's own rule, asked NOW — not first heard of after the batch syncs.
    const bad = personNameProblem(name);
    if (bad) return setMsg(bad);
    const adm = (form.admissionNumber ?? "").trim();
    if (adm && rows.some((r) => (r.admissionNumber ?? "").trim().toLowerCase() === adm.toLowerCase())) {
      return setMsg(`Admission number ${adm} is already on this list.`);
    }
    if (rows.length >= BULK_IMPORT_MAX_ROWS) {
      return setMsg(`One batch carries at most ${BULK_IMPORT_MAX_ROWS} pupils — submit this one, then start the next.`);
    }
    await keep([...rows, Object.fromEntries(Object.entries(form).map(([k, v]) => [k, v.trim()]))]);
    setForm(blank());
    setMsg(`${name} added — kept on this device.`);
  };

  const submit = async () => {
    if (!offline || rows.length === 0) return;
    // The batch goes through the OUTBOX either way: it carries the one key
    // that makes a resend stage nothing twice, and it is sent at once when
    // there is a connection.
    const cleaned = rows.map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== "")));
    await offline.save({ path: "admin/students/import", body: { rows: cleaned }, label: `Pupil registration — ${rows.length} pupil${rows.length === 1 ? "" : "s"}` });
    await keep([]);
    // Say what HAPPENED to the send — not what the browser's online flag says,
    // which stays true on a router with no internet behind it.
    const res = await offline.sendNow();
    const reached = res.sent > 0 && !res.stoppedOn;
    setMsg(
      reached
        ? `Submitted ${cleaned.length} for approval. A different administrator approves the batch before any account is created — it appears in the list below once it reaches the school.`
        : `No connection — the batch of ${cleaned.length} is saved on this device and is sent for approval when the connection returns (see the bar at the top).`,
    );
  };

  const shown = SIS_IMPORT_COLUMNS.filter((c) => ["name", "admissionNumber", "class", "dateOfBirth", "gender"].includes(c.key));
  const more = SIS_IMPORT_COLUMNS.filter((c) => !shown.includes(c));

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Register pupils one at a time</CardTitle>
        <CardDescription>
          Works without a connection. Each pupil is kept on this device as you add them; submit the list as one batch for a second
          administrator to approve — the same review as an uploaded spreadsheet.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <form onSubmit={add} className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {shown.map((c) => (
              <div key={c.key} className="space-y-1">
                <Label htmlFor={`reg-${c.key}`}>
                  {c.label}
                  {c.required ? " *" : ""}
                </Label>
                <Input
                  id={`reg-${c.key}`}
                  type={c.key === "dateOfBirth" ? "date" : "text"}
                  value={form[c.key] ?? ""}
                  onChange={(e) => setForm((f) => ({ ...f, [c.key]: e.target.value }))}
                  placeholder={c.hint ?? undefined}
                />
              </div>
            ))}
          </div>
          <details>
            <summary className="cursor-pointer text-sm text-muted-foreground">More details (address, contact, guardian)</summary>
            <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {more.map((c) => (
                <div key={c.key} className="space-y-1">
                  <Label htmlFor={`reg-${c.key}`}>{c.label}</Label>
                  <Input id={`reg-${c.key}`} value={form[c.key] ?? ""} onChange={(e) => setForm((f) => ({ ...f, [c.key]: e.target.value }))} placeholder={c.hint ?? undefined} />
                </div>
              ))}
            </div>
          </details>
          <Button type="submit" size="sm" disabled={!loaded}>
            Add pupil
          </Button>
        </form>

        {rows.length > 0 && (
          <div className="space-y-2">
            <p className="text-sm font-medium">
              On this device, not yet submitted: {rows.length} pupil{rows.length === 1 ? "" : "s"}
            </p>
            <ul className="divide-y divide-border rounded-md border border-border text-sm">
              {rows.map((r, i) => (
                <li key={i} className="flex items-center justify-between gap-2 px-3 py-1.5">
                  <span>
                    {r.name}
                    <span className="ml-2 text-xs text-muted-foreground">{[r.admissionNumber, r.class].filter(Boolean).join(" · ")}</span>
                  </span>
                  <Button type="button" size="sm" variant="ghost" onClick={() => void keep(rows.filter((_, j) => j !== i))}>
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
            <Button type="button" onClick={() => void submit()}>
              Submit {rows.length} for approval
            </Button>
          </div>
        )}
        {msg && <p className="text-sm text-muted-foreground">{msg}</p>}
      </CardContent>
    </Card>
  );
}
