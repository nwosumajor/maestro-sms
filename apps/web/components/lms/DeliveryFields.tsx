"use client";

// =============================================================================
// WHEN a piece of work is released, and WHO it is for.
// =============================================================================
// Used by the create form and, after saving, by `DeliveryEditor` on each item
// — at any status, because moving a release date or adding a pupil is delivery,
// not content, and does not go back through approval. The server is the rule:
// it re-checks every chosen pupil is on this class's roll and hides scheduled
// or targeted work from everybody else at every door.
// =============================================================================

import * as React from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { readApiError } from "@/lib/api-error";
import { readJson } from "@/lib/read-json";
import { useFormat } from "@/components/shell/RegionProvider";

export interface Delivery {
  /** `datetime-local` value, or "" for "when it is approved". */
  publishAt: string;
  /** Empty = the whole class. */
  audienceStudentIds: string[];
}

export const NO_DELIVERY: Delivery = { publishAt: "", audienceStudentIds: [] };

/** The wire shape: an ISO instant or null, and the pupil list. */
export function deliveryBody(d: Delivery): { publishAt: string | null; audienceStudentIds: string[] } {
  return { publishAt: d.publishAt ? new Date(d.publishAt).toISOString() : null, audienceStudentIds: d.audienceStudentIds };
}

/** An ISO instant as a `datetime-local` value in the browser's own clock. */
export function toLocalInput(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** The class's pupils, for the "only these pupils" choice — fetched only once
 *  that choice is made: the create form is on every content page, and most
 *  work is for the whole class. */
function useRoster(classId: string, enabled: boolean): { pupils: Array<{ id: string; name: string }> | null; error: string | null } {
  const [pupils, setPupils] = React.useState<Array<{ id: string; name: string }> | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!enabled || pupils !== null) return;
    let live = true;
    void (async () => {
      const res = await fetch(`/api/sms/classes/${classId}`);
      if (!live) return;
      if (!res.ok) return setError(await readApiError(res, "The class list could not be loaded."));
      const j = await readJson<{ students?: Array<{ id: string; name: string }> }>(res);
      setPupils(j?.students ?? []);
    })();
    return () => {
      live = false;
    };
  }, [classId, enabled, pupils]);
  return { pupils, error };
}

export function DeliveryFields({
  classId,
  value,
  onChange,
}: {
  classId: string;
  value: Delivery;
  onChange: (d: Delivery) => void;
}) {
  const some = value.audienceStudentIds.length > 0;
  const [choosing, setChoosing] = React.useState(some);
  const { pupils, error } = useRoster(classId, choosing);
  const chosen = new Set(value.audienceStudentIds);
  const toggle = (id: string) =>
    onChange({
      ...value,
      audienceStudentIds: chosen.has(id) ? value.audienceStudentIds.filter((x) => x !== id) : [...value.audienceStudentIds, id],
    });

  return (
    <div className="space-y-3 rounded-md border border-border/60 p-3">
      <div className="space-y-1.5">
        <Label htmlFor={`rel-${classId}`}>Release</Label>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id={`rel-${classId}`}
            type="datetime-local"
            className="w-56"
            value={value.publishAt}
            onChange={(e) => onChange({ ...value, publishAt: e.target.value })}
          />
          {value.publishAt && (
            <Button type="button" size="sm" variant="ghost" onClick={() => onChange({ ...value, publishAt: "" })}>
              Release on approval instead
            </Button>
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          {value.publishAt
            ? "Pupils will not see it — even with a link — until this time, once it is approved. They are told when it opens."
            : "Leave empty to release it as soon as it is approved."}
        </p>
      </div>

      <div className="space-y-1.5">
        <Label>Set for</Label>
        <div className="flex flex-wrap gap-4 text-sm">
          <label className="flex items-center gap-2">
            <input
              type="radio"
              checked={!choosing}
              onChange={() => {
                setChoosing(false);
                onChange({ ...value, audienceStudentIds: [] });
              }}
            />
            The whole class
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" checked={choosing} onChange={() => setChoosing(true)} />
            Only the pupils I choose
          </label>
        </div>
        {choosing &&
          (error ? (
            <p className="text-xs text-destructive">{error}</p>
          ) : pupils === null ? (
            <p className="text-xs text-muted-foreground">Loading the class list…</p>
          ) : pupils.length === 0 ? (
            <p className="text-xs text-muted-foreground">Nobody is on this class&rsquo;s roll yet.</p>
          ) : (
            <div className="max-h-48 space-y-1 overflow-y-auto rounded border border-border p-2">
              {pupils.map((s) => (
                <label key={s.id} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={chosen.has(s.id)} onChange={() => toggle(s.id)} />
                  {s.name}
                </label>
              ))}
            </div>
          ))}
        <p className="text-xs text-muted-foreground">
          {choosing
            ? `${value.audienceStudentIds.length} chosen. Only they — and their parents — see it, are reminded about it, and are counted for it. Nobody else is shown it exists.`
            : "Every pupil in the class (who takes its subject) sees it."}
        </p>
      </div>
    </div>
  );
}

/** Change an item's release time and pupils after it is saved — any status. */
export function DeliveryEditor({
  contentId,
  classId,
  publishAt,
  audienceStudentIds,
  onSaved,
}: {
  contentId: string;
  classId: string;
  publishAt: string | null;
  audienceStudentIds: string[];
  onSaved: () => void;
}) {
  const [open, setOpen] = React.useState(false);
  const [value, setValue] = React.useState<Delivery>({ publishAt: toLocalInput(publishAt), audienceStudentIds });
  const [msg, setMsg] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const { dateTime } = useFormat();
  if (!open) {
    return (
      <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(true)}>
        When &amp; who…
      </Button>
    );
  }
  const save = async () => {
    setBusy(true);
    setMsg(null);
    const res = await fetch(`/api/sms/content/${contentId}/delivery`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(deliveryBody(value)),
    });
    setBusy(false);
    if (!res.ok) return setMsg(await readApiError(res));
    setOpen(false);
    onSaved();
  };
  return (
    <div className="w-full space-y-2">
      <DeliveryFields classId={classId} value={value} onChange={setValue} />
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" disabled={busy} onClick={save}>
          Save
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
        {publishAt && <span className="text-xs text-muted-foreground">Currently released {dateTime(publishAt)}.</span>}
      </div>
      {msg && <p className="text-xs text-destructive">{msg}</p>}
    </div>
  );
}
