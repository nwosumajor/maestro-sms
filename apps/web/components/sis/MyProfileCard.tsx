"use client";

// A family's own school profile: the pupil (or their parent) fills in the
// FAMILY's half and sends it to the class supervisor, then the school office.
//
// The review chain existed with its first door shut — editing and submitting
// asked for a staff permission — while the nightly reminder told every family to
// "open it and press Submit". This is that door: the family's fields only (the
// admission number and the office's notes are the school's, shown, never
// editable), saved through `PUT /students/:id/profile/self`, with the shared
// `ProfileReviewChain` beneath it offering Submit and nothing a family cannot do.

import * as React from "react";
import { SIS_REQUIRED_PROFILE_FIELDS, type MyProfileDto, type Serialized, type SisFamilyField } from "@sms/types";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useFormat } from "@/components/shell/RegionProvider";
import { readApiError } from "@/lib/api-error";
import { ProfileReviewChain } from "./ProfileReviewChain";

const FIELDS: Array<{ key: SisFamilyField; label: string; type?: string; autoComplete?: string }> = [
  { key: "dateOfBirth", label: "Date of birth", type: "date", autoComplete: "bday" },
  { key: "gender", label: "Gender" },
  { key: "phone", label: "Phone", type: "tel", autoComplete: "tel" },
  { key: "email", label: "Email", type: "email", autoComplete: "email" },
  { key: "addressLine1", label: "Address", autoComplete: "address-line1" },
  { key: "addressLine2", label: "Address (line 2)", autoComplete: "address-line2" },
  { key: "city", label: "Town / city", autoComplete: "address-level2" },
  { key: "state", label: "State / region", autoComplete: "address-level1" },
  { key: "country", label: "Country", autoComplete: "country-name" },
  { key: "postalCode", label: "Postal code", autoComplete: "postal-code" },
];
const REQUIRED = new Set<string>(SIS_REQUIRED_PROFILE_FIELDS);

export function MyProfileCard({ initial, isSelf }: { initial: Serialized<MyProfileDto>; isSelf: boolean }) {
  const { today } = useFormat();
  const [current, setCurrent] = React.useState(initial);
  const [form, setForm] = React.useState<Record<SisFamilyField, string>>(() => toForm(initial.fields));
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<{ ok: boolean; text: string } | null>(null);
  // Remounts the review panel after a save, so "still to fill in" and the
  // status it shows are the server's answer about the record just saved.
  const [version, setVersion] = React.useState(0);

  const status = current.completion.status;
  const withReviewer = status === "SUBMITTED";
  const dirty = FIELDS.some((f) => (form[f.key] ?? "") !== (current.fields[f.key] ?? ""));

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    // Only what changed is sent — a field nobody touched is never rewritten.
    const body = Object.fromEntries(
      FIELDS.filter((f) => (form[f.key] ?? "") !== (current.fields[f.key] ?? "")).map((f) => [f.key, form[f.key].trim() || null]),
    );
    const res = await fetch(`/api/sms/students/${current.studentId}/profile/self`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    setBusy(false);
    if (!res.ok) return setMsg({ ok: false, text: await readApiError(res) });
    const saved = (await res.json()) as Serialized<MyProfileDto>;
    const reopened = status === "APPROVED" && saved.completion.status !== "APPROVED";
    setCurrent(saved);
    setForm(toForm(saved.fields));
    setVersion((v) => v + 1);
    setMsg({
      ok: true,
      text: reopened
        ? "Saved. Because the approved record changed, it needs checking again — submit it when you are ready."
        : saved.completion.complete
          ? "Saved. Everything needed is filled in — submit it below for review."
          : "Saved.",
    });
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">{isSelf ? "Your details" : current.studentName}</CardTitle>
          <CardDescription>
            {[current.className, current.admissionNumber ? `Admission no. ${current.admissionNumber}` : null].filter(Boolean).join(" · ") ||
              "Not yet in a class"}
            {" — "}the admission number and class are set by the school office.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {withReviewer && (
            <p className="mb-3 rounded-md border border-border bg-muted/40 p-2 text-sm">
              {current.completion.supervisorReviewedAt
                ? "This is with the school office for approval, so it cannot be changed now. If something is wrong, ask the office to send it back."
                : "This is with the class supervisor, so it cannot be changed now. If something is wrong, ask them to send it back."}
            </p>
          )}
          {status === "APPROVED" && (
            <p className="mb-3 text-sm text-muted-foreground">Approved. You can still correct it — a change sends it back for checking.</p>
          )}
          <form onSubmit={save} className="space-y-4">
            <fieldset disabled={withReviewer || busy} className="grid gap-3 sm:grid-cols-2">
              {FIELDS.map((f) => (
                <div key={f.key} className="space-y-1">
                  <Label htmlFor={`${current.studentId}-${f.key}`}>
                    {f.label}
                    {REQUIRED.has(f.key) && <span className="text-destructive" aria-hidden> *</span>}
                  </Label>
                  <Input
                    id={`${current.studentId}-${f.key}`}
                    type={f.type ?? "text"}
                    autoComplete={f.autoComplete}
                    required={false}
                    aria-required={REQUIRED.has(f.key)}
                    // The school's day, never the browser's UTC one.
                    max={f.type === "date" ? today() : undefined}
                    value={form[f.key] ?? ""}
                    onChange={(e) => setForm({ ...form, [f.key]: e.target.value })}
                    maxLength={f.key === "postalCode" ? 40 : 200}
                  />
                </div>
              ))}
            </fieldset>
            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" disabled={withReviewer || busy || !dirty}>
                {busy ? "Saving…" : "Save"}
              </Button>
              <span className="text-xs text-muted-foreground">
                <span className="text-destructive">*</span> needed before it can be submitted
              </span>
            </div>
            {msg && <p className={msg.ok ? "text-sm text-muted-foreground" : "text-sm text-destructive"}>{msg.text}</p>}
          </form>
        </CardContent>
      </Card>
      {/* Submit only: the review stages are the supervisor's and the office's. */}
      <ProfileReviewChain key={version} studentId={current.studentId} canSubmit canReview={false} canApprove={false} />
    </div>
  );
}

function toForm(fields: Record<SisFamilyField, string | null>): Record<SisFamilyField, string> {
  return Object.fromEntries(FIELDS.map((f) => [f.key, fields[f.key] ?? ""])) as Record<SisFamilyField, string>;
}
