"use client";

import * as React from "react";
import Link from "next/link";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { readApiError } from "@/lib/api-error";
import { readJson } from "@/lib/read-json";

type Found = { items: Array<{ id: string; name: string }>; total: number };

/**
 * Find a pupil to take money for (the cash desk, stage 6c). Searched on the
 * server — a desk never loads the whole roll into a dropdown — and it says how
 * many matched, so "not on the roll" and "one of the ones not shown" read
 * differently. Each result opens the pupil's pay page, which spreads one
 * payment across their open bills.
 */
export function PupilFinder() {
  const [q, setQ] = React.useState("");
  const [found, setFound] = React.useState<Found | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    const term = q.trim();
    if (term.length < 2) {
      setFound(null);
      return;
    }
    const ctl = new AbortController();
    const t = setTimeout(async () => {
      setError(null);
      const res = await fetch(`/api/sms/fees/pupils/search?q=${encodeURIComponent(term)}`, { signal: ctl.signal }).catch(() => null);
      if (!res) return;
      if (!res.ok) return setError(await readApiError(res));
      setFound(await readJson<Found>(res));
    }, 250);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [q]);

  return (
    <div className="space-y-2">
      <Label htmlFor="pupil-q">Take a payment for</Label>
      <Input id="pupil-q" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Type at least two letters of the pupil's name" autoComplete="off" />
      {error && <p className="text-sm text-destructive">{error}</p>}
      {found && (
        <div className="space-y-1">
          {found.items.length === 0 ? (
            <p className="text-sm text-muted-foreground">No pupil on roll matches &ldquo;{q.trim()}&rdquo;.</p>
          ) : (
            <ul className="divide-y divide-border rounded-md border border-border">
              {found.items.map((s) => (
                <li key={s.id}>
                  <Link href={`/fees/students/${s.id}/pay`} className="block px-3 py-2 text-sm hover:bg-muted">
                    {s.name}
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {found.total > found.items.length && (
            <p className="text-xs text-muted-foreground">
              Showing {found.items.length} of {found.total} — type more of the name to narrow it.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
