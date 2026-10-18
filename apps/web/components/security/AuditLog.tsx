"use client";

import type { AuditActorSearchDto, AuditLogRowDto, Serialized } from "@sms/types";
import Link from "next/link";
import { useFormat } from "@/components/shell/RegionProvider";
import * as React from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { readJson } from "@/lib/read-json";

import { readApiError } from "@/lib/api-error";

type Row = Serialized<AuditLogRowDto>;

const isSecurity = (a: string) => a.startsWith("security.") || a.includes("medical") || a.includes("download");

/** The current filter with some keys changed — for the row links. */
function withFilter(query: string, over: Record<string, string | undefined>): string {
  const q = new URLSearchParams(query);
  for (const [k, v] of Object.entries(over)) (v ? q.set(k, v) : q.delete(k));
  return `/admin/audit${q.size ? `?${q}` : ""}`;
}

/**
 * "By person": search the school's members by name on the server (capped, with
 * the total) and submit the chosen id with the filter form. The chosen person
 * is HELD in state, so it survives the search box being cleared.
 */
export function AuditActorPicker({ actorId, actorName }: { actorId: string | null; actorName: string | null }) {
  const [chosen, setChosen] = React.useState<{ id: string; name: string } | null>(
    actorId ? { id: actorId, name: actorName ?? "the chosen person" } : null,
  );
  const [q, setQ] = React.useState("");
  const [found, setFound] = React.useState<Serialized<AuditActorSearchDto> | null>(null);
  React.useEffect(() => {
    const term = q.trim();
    if (!term) {
      setFound(null);
      return;
    }
    const ctl = new AbortController();
    const t = setTimeout(async () => {
      try {
        const res = await fetch(`/api/sms/security/audit/actors?q=${encodeURIComponent(term)}`, { signal: ctl.signal });
        if (res.ok) setFound(await readJson<Serialized<AuditActorSearchDto>>(res));
      } catch {
        /* superseded by the next keystroke */
      }
    }, 250);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [q]);

  return (
    <div className="relative space-y-1.5">
      <Label htmlFor="au-person">Person</Label>
      {chosen ? (
        <div className="flex h-9 items-center gap-2 text-sm">
          <input type="hidden" name="actorId" value={chosen.id} />
          <input type="hidden" name="actorName" value={chosen.name} />
          <span className="font-medium">{chosen.name}</span>
          <Button type="button" size="sm" variant="ghost" onClick={() => setChosen(null)}>Change</Button>
        </div>
      ) : (
        <>
          <Input id="au-person" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Anyone — type a name" className="w-52" autoComplete="off" />
          {q.trim() && found && (
            <ul className="absolute z-10 mt-1 max-h-56 w-64 overflow-auto rounded-md border bg-background text-sm shadow">
              {found.items.length === 0 ? (
                <li className="px-3 py-1.5 text-muted-foreground">Nobody at this school matches.</li>
              ) : (
                found.items.map((u) => (
                  <li key={u.id}>
                    <button type="button" className="w-full px-3 py-1.5 text-left hover:bg-muted" onClick={() => { setChosen(u); setQ(""); }}>
                      {u.name}
                    </button>
                  </li>
                ))
              )}
              {found.total > found.items.length && (
                <li className="px-3 py-1.5 text-xs text-muted-foreground">{found.total - found.items.length} more match — keep typing.</li>
              )}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

/** Paginated audit table: renders the first server-fetched page, then appends
 *  further pages via the keyset cursor on demand (no offset scan). */
export function AuditLog({
  initial,
  nextCursor,
  query,
}: {
  initial: Row[];
  nextCursor: string | null;
  query: string;
}) {
  // Dates follow the SCHOOL's timezone, not the platform's.
  const { dateTime } = useFormat();
  const [rows, setRows] = React.useState<Row[]>(initial);
  const [cursor, setCursor] = React.useState<string | null>(nextCursor);
  const [busy, setBusy] = React.useState(false);
  const [err, setErr] = React.useState<string | null>(null);

  // Reset when the server sends a new first page (e.g. a filter changed).
  React.useEffect(() => {
    setRows(initial);
    setCursor(nextCursor);
    setErr(null);
  }, [initial, nextCursor]);

  const loadMore = async () => {
    if (!cursor) return;
    setBusy(true);
    setErr(null);
    const sep = query ? "&" : "";
    const res = await fetch(`/api/sms/security/audit?${query}${sep}cursor=${encodeURIComponent(cursor)}`);
    setBusy(false);
    if (!res.ok) {
      setErr(await readApiError(res));
      return;
    }
    const page = await readJson<{ entries: Row[]; nextCursor: string | null }>(res);
    if (!page) return;
    setRows((prev) => [...prev, ...page.entries]);
    setCursor(page.nextCursor);
  };

  return (
    <Card>
      <CardContent className="overflow-x-auto p-0">
        <table className="w-full text-sm">
          <thead className="border-b border-border text-left text-muted-foreground">
            <tr>
              <th className="px-4 py-2.5 font-medium">When</th>
              <th className="px-4 py-2.5 font-medium">Actor</th>
              <th className="px-4 py-2.5 font-medium">Action</th>
              <th className="px-4 py-2.5 font-medium">Record</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-b border-border last:border-0">
                <td className="whitespace-nowrap px-4 py-2 text-muted-foreground">{dateTime(r.createdAt)}</td>
                <td className="px-4 py-2">
                  <Link href={withFilter(query, { actorId: r.actorId, actorName: r.actorName })} className="hover:underline" title="Everything this person did">
                    {r.actorName}
                  </Link>
                </td>
                <td className="px-4 py-2">
                  <code className={isSecurity(r.action) ? "text-destructive" : ""}>{r.action}</code>
                </td>
                <td className="px-4 py-2 text-muted-foreground">
                  {r.entity}{" "}
                  {/* Which record — and its whole history, one click away. */}
                  <Link
                    href={withFilter(query, { entity: r.entity, entityId: r.entityId, action: undefined, actorId: undefined, actorName: undefined })}
                    className="font-mono text-xs underline"
                    title={`History of ${r.entity} ${r.entityId}`}
                  >
                    {r.entityId.slice(0, 8)}
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="flex items-center gap-3 px-4 py-3">
          {cursor ? (
            <Button variant="outline" size="sm" onClick={loadMore} disabled={busy}>
              {busy ? "Loading…" : "Load more"}
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">
              {query ? "End of the matching entries" : "End of log"} · {rows.length} shown
            </span>
          )}
          {err && <span className="text-xs text-destructive">{err}</span>}
        </div>
      </CardContent>
    </Card>
  );
}
