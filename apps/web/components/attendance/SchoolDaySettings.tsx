"use client";

// The school day: when pupils and staff are expected, and how much grace a late
// arrival gets — on the SCHOOL's clock (its timezone, shown), so the same 07:45
// means each school's own morning. Readable by everyone who reads attendance
// (a teacher should know what "late" was judged against); changing it is
// school-wide configuration: rbac.manage + password re-confirmation.
import * as React from "react";
import { useRouter } from "next/navigation";
import { DEFAULT_LATE_GRACE_MINUTES, MAX_LATE_GRACE_MINUTES, type SchoolDaySettingsDto, type Serialized } from "@sms/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { sendWithStepUp } from "@/lib/stepup";
import { readApiError } from "@/lib/api-error";

import { NumberInput } from "@/components/ui/number-input";
export function SchoolDaySettings({ initial, canEdit }: { initial: Serialized<SchoolDaySettingsDto> | null; canEdit: boolean }) {
  const router = useRouter();
  const [pupil, setPupil] = React.useState(initial?.pupilResumptionTime ?? "");
  const [staff, setStaff] = React.useState(initial?.staffResumptionTime ?? initial?.effective.staffResumptionTime ?? "");
  const [grace, setGrace] = React.useState(String(initial?.lateGraceMinutes ?? DEFAULT_LATE_GRACE_MINUTES));
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<{ text: string; ok: boolean } | null>(null);

  if (!initial) {
    return (
      <Card>
        <CardContent className="py-4 text-sm text-destructive">The school day settings could not be loaded — reload to try again.</CardContent>
      </Card>
    );
  }

  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const g = Number(grace);
      const res = await sendWithStepUp("PUT", "attendance/school-day", {
        pupilResumptionTime: pupil.trim() || null,
        staffResumptionTime: staff.trim() || null,
        lateGraceMinutes: grace.trim() === "" ? null : g,
      });
      if (!res.ok) {
        setMsg({ text: await readApiError(res), ok: false });
        return;
      }
      setMsg({ text: "Saved. It applies from the next arrival; marks already made are not changed.", ok: true });
      router.refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">The school day</CardTitle>
        <CardDescription>
          When pupils and staff are expected, on the school&rsquo;s clock ({initial.timezone}). A pupil scanned in at the gate, or a member of
          staff clocking in, after this time plus the grace is marked late. A teacher can still mark a pupil late on the register.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {canEdit ? (
          <div className="flex flex-wrap items-end gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="sd-pupil">Pupils resume</Label>
              <Input id="sd-pupil" type="time" className="w-32" value={pupil} onChange={(e) => setPupil(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="sd-staff">Staff resume</Label>
              <Input id="sd-staff" type="time" className="w-32" value={staff} onChange={(e) => setStaff(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="sd-grace">Grace (minutes)</Label>
              <NumberInput
                id="sd-grace"
                min={0}
                max={MAX_LATE_GRACE_MINUTES}
                className="w-24"
                value={grace}
                onChange={(e) => setGrace(e.target.value)}
              />
            </div>
            <Button size="sm" onClick={() => void save()} disabled={busy}>
              {busy ? "Saving…" : "Save"}
            </Button>
          </div>
        ) : (
          <p className="text-sm">
            Pupils resume at <span className="font-medium">{initial.pupilResumptionTime ?? "— (not set)"}</span>, staff at{" "}
            <span className="font-medium">{initial.effective.staffResumptionTime}</span>, with {initial.effective.graceMinutes} minutes&rsquo; grace.
          </p>
        )}
        {canEdit && !initial.pupilResumptionTime && (
          <p className="mt-2 text-xs text-muted-foreground">
            No pupil resumption time is set yet, so the gate scan never marks a pupil late — set one to start.
          </p>
        )}
        {msg && <p className={`mt-2 text-sm ${msg.ok ? "text-muted-foreground" : "text-destructive"}`}>{msg.text}</p>}
      </CardContent>
    </Card>
  );
}
