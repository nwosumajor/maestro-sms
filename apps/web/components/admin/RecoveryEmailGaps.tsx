"use client";

// Members who cannot reset a forgotten password by email: their sign-in ID is
// not a mailbox and no recovery email is on file. An administrator may PROPOSE
// one — only for an account that has none, never replacing one — and it takes
// effect when the person opens the link sent to that address. The member is
// told in-app. The list is paged and counted in SQL on the server.

import * as React from "react";
import type { MemberRecoveryEmailDto, Serialized } from "@sms/types";
import { postWithStepUp } from "@/lib/stepup";
import { readApiError } from "@/lib/api-error";
import { readJson } from "@/lib/read-json";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

type Page = {
  items: Serialized<MemberRecoveryEmailDto>[];
  total: number;
  page: number;
  pageSize: number;
  byGroup: { staff: number; parents: number };
};
type Group = "" | "staff" | "parents";

export function RecoveryEmailGaps() {
  const [q, setQ] = React.useState("");
  const [group, setGroup] = React.useState<Group>("");
  const [page, setPage] = React.useState(1);
  const [data, setData] = React.useState<Page | null>(null);
  const [loadErr, setLoadErr] = React.useState<string | null>(null);
  const [open, setOpen] = React.useState<string | null>(null);
  const [address, setAddress] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<Record<string, string>>({});

  const load = React.useCallback(async (p: number, query: string, g: Group) => {
    setLoadErr(null);
    const qs = new URLSearchParams({ page: String(p) });
    if (query.trim()) qs.set("q", query.trim());
    if (g) qs.set("group", g);
    const res = await fetch(`/api/sms/security/recovery-email/missing?${qs}`);
    if (!res.ok) {
      setLoadErr(await readApiError(res));
      return;
    }
    setData(await readJson<Page>(res));
  }, []);

  React.useEffect(() => {
    void load(page, q, group);
    // q is applied on submit, not on every keystroke
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, group, load]);

  const propose = async (userId: string) => {
    if (!address.trim()) return;
    setBusy(true);
    const res = await postWithStepUp(`security/recovery-email/members/${userId}`, { email: address.trim() });
    setBusy(false);
    const text = res.ok
      ? `Confirmation link sent to ${address.trim()}. It takes effect when it is opened; they have been told in-app.`
      : await readApiError(res);
    setMsg((m) => ({ ...m, [userId]: text }));
    if (res.ok) {
      setOpen(null);
      setAddress("");
    }
  };

  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">
          Accounts with no email address{data ? ` (${data.total})` : ""}
        </CardTitle>
        <CardDescription>
          These members sign in with an ID that is not a mailbox and have no real email address on file, so
          school notices reach them in-app only and a forgotten password cannot be reset by email. Each person
          can add one on their Account page. If somebody is
          locked out, you can propose one here: it only takes effect when they open the link sent to it, and
          you cannot replace an address a member already has.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {data && (
          <div className="flex flex-wrap gap-2 text-sm" role="tablist" aria-label="Who is missing an email address">
            {([
              ["", "Everybody"],
              ["staff", `Staff (${data.byGroup.staff})`],
              ["parents", `Parents (${data.byGroup.parents})`],
            ] as Array<[Group, string]>).map(([g, label]) => (
              <Button
                key={g || "all"}
                type="button"
                size="sm"
                role="tab"
                aria-selected={group === g}
                variant={group === g ? "default" : "outline"}
                onClick={() => { setGroup(g); setPage(1); }}
              >
                {label}
              </Button>
            ))}
          </div>
        )}
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setPage(1);
            void load(1, q, group);
          }}
        >
          <Input className="w-64" placeholder="Search by name or sign-in ID" value={q} onChange={(e) => setQ(e.target.value)} />
          <Button type="submit" variant="outline">Search</Button>
        </form>
        {loadErr && <p className="text-sm text-destructive">{loadErr}</p>}
        {data && data.items.length === 0 && (
          <p className="text-sm text-muted-foreground">
            {q.trim() ? "Nobody matching that search is missing an email address." : "Everybody here has an email address on file."}
          </p>
        )}
        <ul className="divide-y rounded-md border">
          {data?.items.map((m) => (
            <li key={m.userId} className="space-y-2 px-3 py-2 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  <span className="font-medium">{m.name}</span>{" "}
                  <span className="font-mono text-xs text-muted-foreground">{m.signInId}</span>
                </span>
                <Button size="sm" variant="outline" onClick={() => { setOpen(open === m.userId ? null : m.userId); setAddress(""); }}>
                  {open === m.userId ? "Cancel" : "Propose an email address"}
                </Button>
              </div>
              {open === m.userId && (
                <form
                  className="flex flex-wrap items-center gap-2"
                  onSubmit={(e) => { e.preventDefault(); void propose(m.userId); }}
                >
                  <Input type="email" className="w-72" placeholder="their own email, e.g. name@gmail.com" value={address} onChange={(e) => setAddress(e.target.value)} required />
                  <Button type="submit" size="sm" disabled={busy || !address.trim()}>{busy ? "Sending…" : "Send confirmation link"}</Button>
                </form>
              )}
              {msg[m.userId] && <p className="text-xs text-muted-foreground">{msg[m.userId]}</p>}
            </li>
          ))}
        </ul>
        {data && data.total > data.pageSize && (
          <div className="flex items-center gap-2 text-sm">
            <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button>
            <span className="text-muted-foreground">Page {page} of {pages}</span>
            <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
