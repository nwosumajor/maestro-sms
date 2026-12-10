"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { EVENT_CATEGORIES, EVENT_CATEGORY_LABELS, MEETING_PROVIDERS, MEETING_PROVIDER_LABELS } from "@sms/types";
import type { CalendarEventDto, Serialized } from "@sms/types";
import { readApiError } from "@/lib/api-error";

/** What an edit starts from: the SERIES as stored, not the occurrence clicked. */
export type EditableEvent = Pick<
  Serialized<CalendarEventDto>,
  "id" | "title" | "startsAt" | "endsAt" | "allDay" | "audience" | "recurrence" | "recurrenceUntil" | "recurrenceDays" | "provider" | "category"
>;

const pad = (n: number) => String(n).padStart(2, "0");
/** An instant as this BROWSER's local date (and time) — the zone the inputs speak. */
function localInput(iso: string | null | undefined, dateOnly: boolean): string {
  if (!iso) return "";
  const d = new Date(iso);
  const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return dateOnly ? day : `${day}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Add an event, or — given `editing` — correct one. Editing is the same form,
 * filled in: two forms would be two sets of rules about what an event is.
 */
export function EventForm({ editing, onDone }: { editing?: EditableEvent; onDone?: () => void } = {}) {
  const router = useRouter();
  const isEdit = !!editing;
  // Unique input ids: an edit form can be open beside the add form.
  const idp = isEdit ? `ev-${editing!.id.slice(0, 8)}` : "ev";
  const [title, setTitle] = React.useState(editing?.title ?? "");
  const [startsAt, setStartsAt] = React.useState(localInput(editing?.startsAt, !!editing?.allDay));
  const [audience, setAudience] = React.useState<"ALL" | "STAFF">(editing?.audience === "STAFF" ? "STAFF" : "ALL");
  // What KIND of event — the colour it takes on the month view.
  const [category, setCategory] = React.useState<string>(editing?.category ?? "GENERAL");
  // Optional video meeting — this is what makes a STAFF-audience event usable as
  // an actual staff meeting. The server validates the URL's host and only
  // releases it inside the join window.
  const [provider, setProvider] = React.useState(editing?.provider ?? "");
  const [joinUrl, setJoinUrl] = React.useState("");
  // AN ALL-DAY EVENT, AND ONE THAT ENDS.
  //
  // The form's own placeholder said "e.g. Mid-term break" — a multi-day,
  // all-day event it could not create. `endsAt` and `allDay` have been on the
  // schema since the module shipped and no screen sent either, so every entry
  // was a single instant and a school could not put a holiday on its calendar.
  const [allDay, setAllDay] = React.useState(!!editing?.allDay);
  const [endsAt, setEndsAt] = React.useState(localInput(editing?.endsAt, !!editing?.allDay));
  // AND ONE THAT REPEATS. The expansion engine (`@sms/types/recurrence.ts`) has
  // DAILY / WEEKLY / MONTHLY, per-weekday selection and an end date, is unit
  // tested, and was reachable from nothing.
  const [recurrence, setRecurrence] = React.useState(editing?.recurrence ?? "NONE");
  const [recurrenceUntil, setRecurrenceUntil] = React.useState(localInput(editing?.recurrenceUntil, true));
  const [recurrenceDays, setRecurrenceDays] = React.useState<string[]>(
    Array.isArray(editing?.recurrenceDays) ? (editing.recurrenceDays as string[]) : [],
  );
  const [busy, setBusy] = React.useState(false);
  const [err, setErr] = React.useState<string | null>(null);

  const toggleDay = (d: string) =>
    setRecurrenceDays((prev) => (prev.includes(d) ? prev.filter((x) => x !== d) : [...prev, d]));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title || !startsAt) return;
    setBusy(true);
    setErr(null);
    const res = await fetch(isEdit ? `/api/sms/events/${editing!.id}` : "/api/sms/events", {
      method: isEdit ? "PUT" : "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title,
        // An ALL-DAY event is a whole day, so it starts at midnight and ends at
        // the end of its last day. A `datetime-local` cannot express that, so
        // the date inputs are plain dates and the times are supplied here —
        // otherwise "Mid-term break" would begin at whatever o'clock somebody
        // happened to pick.
        startsAt: allDay ? new Date(`${startsAt}T00:00:00`).toISOString() : new Date(startsAt).toISOString(),
        ...(endsAt
          ? { endsAt: allDay ? new Date(`${endsAt}T23:59:59`).toISOString() : new Date(endsAt).toISOString() }
          : {}),
        allDay,
        audience,
        category,
        ...(recurrence !== "NONE"
          ? {
              recurrence,
              // Only WEEKLY uses the day list; sending it otherwise would be a
              // value the engine ignores and a reader has to explain.
              ...(recurrence === "WEEKLY" && recurrenceDays.length > 0 ? { recurrenceDays } : {}),
              // An end date is OPTIONAL and the engine bounds every read by its
              // own window either way — but without one a weekly assembly
              // entered for one term is still on the calendar years later.
              ...(recurrenceUntil ? { recurrenceUntil: new Date(`${recurrenceUntil}T23:59:59`).toISOString() } : {}),
            }
          : {}),
        // On an EDIT the link is hidden from everyone but its creator outside the
        // join window, so an untouched link field is "keep it" (omitted), and
        // choosing In person is an explicit "no meeting" (null).
        ...(isEdit
          ? provider
            ? joinUrl
              ? { provider, joinUrl }
              : {}
            : { provider: null, joinUrl: null }
          : { provider: provider || undefined, joinUrl: provider ? joinUrl : undefined }),
      }),
    });
    setBusy(false);
    if (res.ok && isEdit) {
      onDone?.();
      router.refresh();
    } else if (res.ok) {
      setTitle("");
      setStartsAt("");
      setEndsAt("");
      setAllDay(false);
      setRecurrence("NONE");
      setCategory("GENERAL");
      setRecurrenceUntil("");
      setRecurrenceDays([]);
      setProvider("");
      setJoinUrl("");
      router.refresh();
    }
    else setErr(await readApiError(res));
  };

  const body = (
        <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
          <div className="flex-1 space-y-1.5"><Label htmlFor={`${idp}-title`}>Title</Label><Input id={`${idp}-title`} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Mid-term break" /></div>
          <label className="flex items-center gap-1.5 self-end pb-2 text-sm">
            <input
              type="checkbox"
              checked={allDay}
              onChange={(e) => {
                // The two inputs take different VALUE formats, so a stale value
                // from the other mode is not a date the browser will accept.
                setAllDay(e.target.checked);
                setStartsAt("");
                setEndsAt("");
              }}
            />
            All day
          </label>
          <div className="space-y-1.5">
            <Label htmlFor={`${idp}-when`}>{allDay ? "First day" : "When"}</Label>
            <Input
              id={`${idp}-when`}
              type={allDay ? "date" : "datetime-local"}
              value={startsAt}
              onChange={(e) => setStartsAt(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${idp}-end`}>{allDay ? "Last day" : "Ends"} <span className="font-normal text-muted-foreground">(optional)</span></Label>
            <Input
              id={`${idp}-end`}
              type={allDay ? "date" : "datetime-local"}
              value={endsAt}
              onChange={(e) => setEndsAt(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${idp}-rec`}>Repeats</Label>
            <select
              id={`${idp}-rec`}
              value={recurrence}
              onChange={(e) => setRecurrence(e.target.value)}
              className="h-9 rounded-md border border-input bg-background px-3 text-sm"
            >
              <option value="NONE">Does not repeat</option>
              <option value="DAILY">Every day</option>
              <option value="WEEKLY">Every week</option>
              <option value="MONTHLY">Every month</option>
            </select>
          </div>
          {recurrence === "WEEKLY" && (
            <div className="space-y-1.5">
              <Label>On these days <span className="font-normal text-muted-foreground">(defaults to the start day)</span></Label>
              <div className="flex gap-1">
                {(["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"] as const).map((d) => (
                  <button
                    key={d}
                    type="button"
                    aria-label={`Repeat on ${d}`}
                    aria-pressed={recurrenceDays.includes(d)}
                    onClick={() => toggleDay(d)}
                    className={`h-9 w-10 rounded-md border text-xs ${
                      recurrenceDays.includes(d)
                        ? "border-primary bg-primary/15 text-primary"
                        : "border-input bg-background text-muted-foreground"
                    }`}
                  >
                    {d[0] + d.slice(1, 2).toLowerCase()}
                  </button>
                ))}
              </div>
            </div>
          )}
          {recurrence !== "NONE" && (
            <div className="space-y-1.5">
              <Label htmlFor={`${idp}-until`}>Until <span className="font-normal text-muted-foreground">(optional)</span></Label>
              <Input id={`${idp}-until`} type="date" value={recurrenceUntil} onChange={(e) => setRecurrenceUntil(e.target.value)} />
              <p className="text-xs text-muted-foreground">
                Leave it blank and it repeats indefinitely — fine for an assembly, wrong for something
                that ends with the term.
              </p>
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor={`${idp}-cat`}>Type</Label>
            <select id={`${idp}-cat`} value={category} onChange={(e) => setCategory(e.target.value)} className="h-9 rounded-md border border-input bg-background px-3 text-sm">
              {EVENT_CATEGORIES.map((c) => <option key={c} value={c}>{EVENT_CATEGORY_LABELS[c]}</option>)}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${idp}-aud`}>Audience</Label>
            <select id={`${idp}-aud`} value={audience} onChange={(e) => setAudience(e.target.value as "ALL" | "STAFF")} className="h-9 rounded-md border border-input bg-background px-3 text-sm">
              <option value="ALL">Everyone</option>
              <option value="STAFF">Staff only</option>
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${idp}-prov`}>Meeting</Label>
            <select id={`${idp}-prov`} value={provider} onChange={(e) => setProvider(e.target.value)} className="h-9 rounded-md border border-input bg-background px-3 text-sm">
              <option value="">In person</option>
              {MEETING_PROVIDERS.map((mp) => <option key={mp} value={mp}>{MEETING_PROVIDER_LABELS[mp]}</option>)}
            </select>
          </div>
          {provider && (
            <div className="flex-1 space-y-1.5">
              <Label htmlFor={`${idp}-url`}>Join link</Label>
              <Input
                id={`${idp}-url`}
                value={joinUrl}
                onChange={(e) => setJoinUrl(e.target.value)}
                placeholder={
                  isEdit && editing?.provider === provider
                    ? "Leave blank to keep the current link"
                    : "https://teams.microsoft.com/l/meetup-join/…"
                }
                required={!(isEdit && editing?.provider === provider)}
              />
            </div>
          )}
          {isEdit && editing?.recurrence && editing.recurrence !== "NONE" && (
            <p className="w-full text-xs text-muted-foreground">
              This event repeats. Saving changes <strong>every</strong> occurrence, past and future.
            </p>
          )}
          <Button type="submit" disabled={busy}>{isEdit ? "Save changes" : "Add"}</Button>
          {isEdit && (
            <Button type="button" variant="ghost" onClick={onDone} disabled={busy}>Cancel</Button>
          )}
          {err && <p className="w-full text-sm text-destructive">{err}</p>}
        </form>
  );

  // Inside an event's own row it needs no card of its own.
  if (isEdit) return body;
  return (
    <Card>
      <CardHeader><CardTitle className="text-base">Add an event</CardTitle></CardHeader>
      <CardContent>{body}</CardContent>
    </Card>
  );
}
