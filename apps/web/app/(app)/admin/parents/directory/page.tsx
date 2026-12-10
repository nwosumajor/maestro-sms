// The guardian directory — every parent in the school and the children linked
// to each.
//
// Onboarding creates these links and, until this page, nothing showed them
// afterwards: "who are this child's guardians?" meant opening pupils one at a
// time, and a parent whose onboarding linked no child was invisible.
//
// A server component over a paged, searched API read. Search runs in SQL over
// the WHOLE roll (a child's name or admission number finds their guardian), so
// page 1 is never the only place an answer can be; the two counts at the top
// are the whole school and do not move with the search.

import type { GuardianDirectoryPageDto, Serialized } from "@sms/types";
import { MODULES } from "@sms/types";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { requireModule } from "@/lib/module-gate";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Button, buttonVariants } from "@/components/ui/button";
import { LoadFailure } from "@/components/ui/load-failure";

export const dynamic = "force-dynamic";

type View = "CURRENT" | "ALL" | "UNLINKED";
const VIEW_PHRASE: Record<View, string> = {
  CURRENT: "current families",
  ALL: "parent accounts",
  UNLINKED: "parents with no child linked",
};

// Next 14: searchParams is a plain object, not a Promise.
export default async function GuardianDirectoryPage({
  searchParams,
}: {
  searchParams?: { q?: string; page?: string; view?: string };
}) {
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.SIS);
  if (!hasPermission(user.permissions, "parent.import") && !hasPermission(user.permissions, "parent.import.approve")) {
    redirect("/dashboard");
  }

  const q = (searchParams?.q ?? "").trim().slice(0, 100);
  const page = Math.max(1, Number.parseInt(searchParams?.page ?? "1", 10) || 1);
  // CURRENT by default: ten years in, most parent accounts belong to families
  // whose children have left, and they would bury today's families by name.
  const view: View = searchParams?.view === "ALL" || searchParams?.view === "UNLINKED" ? searchParams.view : "CURRENT";
  const canSeeStudents = hasPermission(user.permissions, "student.profile.read");

  const data = await apiGet<Serialized<GuardianDirectoryPageDto>>(
    `/admin/parents/directory?q=${encodeURIComponent(q)}&page=${page}&view=${view}`,
  );

  /** A link back to this page with one thing changed, keeping the rest. */
  const hrefWith = (over: { q?: string; page?: number; view?: View }) => {
    const next = new URLSearchParams();
    const nq = over.q ?? q;
    const nv = over.view ?? view;
    if (nq) next.set("q", nq);
    if (nv !== "CURRENT") next.set("view", nv);
    next.set("page", String(over.page ?? 1));
    return `/admin/parents/directory?${next.toString()}`;
  };

  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const first = data && data.total > 0 ? (data.page - 1) * data.pageSize + 1 : 0;
  const last = data ? Math.min(data.page * data.pageSize, data.total) : 0;

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="admin" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex items-center justify-between gap-4">
          <PageHeader
            title={<>Parents &amp; children</>}
            subtitle={<>Every parent account in the school and the children linked to each. Search by a parent&apos;s
              name, email or phone — or by a child&apos;s name or admission number to find their guardians.</>}
          />
          <Link href="/admin/parents" className="shrink-0 text-sm text-muted-foreground hover:underline">
            ← Parent onboarding
          </Link>
        </div>

        {data === null ? (
          <LoadFailure what="The parent directory">
            No parent is listed because the list could not be read, not because there are none. Reload the page to try again.
          </LoadFailure>
        ) : (
          <>
            {/* The three views ARE the counts: each figure is the whole school,
                unmoved by the search, and pressing it opens that list. */}
            <nav aria-label="Which parents" className="grid gap-3 sm:grid-cols-3">
              {(
                [
                  { v: "CURRENT", label: "Current families", n: data.currentParents, sub: "a child still at the school" },
                  { v: "ALL", label: "All parent accounts", n: data.allParents, sub: "including former families" },
                  { v: "UNLINKED", label: "No child linked", n: data.unlinkedParents, sub: "onboarding left unfinished", warn: true },
                ] as const
              ).map((t) => (
                <Link
                  key={t.v}
                  href={hrefWith({ view: t.v, page: 1 })}
                  aria-current={view === t.v ? "page" : undefined}
                  className={`rounded-lg border p-4 transition-colors hover:bg-muted/50 ${
                    view === t.v ? "border-primary bg-primary/5 ring-1 ring-primary" : "bg-card"
                  }`}
                >
                  <p className="text-xs uppercase tracking-wide text-muted-foreground">{t.label}</p>
                  <p className={`font-display text-2xl ${"warn" in t && t.n > 0 ? "text-destructive" : ""}`}>
                    {t.n.toLocaleString()}
                  </p>
                  <p className="text-xs text-muted-foreground">{t.sub}</p>
                </Link>
              ))}
            </nav>

            <form method="get" action="/admin/parents/directory" className="flex flex-wrap items-center gap-2">
              <Input
                name="q"
                defaultValue={q}
                placeholder="Parent name, email, phone — or a child's name / admission no."
                className="min-w-0 flex-1 sm:max-w-md"
                aria-label="Search parents and children"
              />
              {view !== "CURRENT" && <input type="hidden" name="view" value={view} />}
              <Button type="submit" size="sm">
                Search
              </Button>
              {q && (
                <Link href={hrefWith({ q: "", page: 1 })} className={buttonVariants({ variant: "ghost", size: "sm" })}>
                  Clear
                </Link>
              )}
            </form>

            <p className="text-sm text-muted-foreground" aria-live="polite">
              {data.total === 0
                ? q
                  ? `No parent matches “${q}” in ${VIEW_PHRASE[view]}.${view === "CURRENT" ? " Try All parent accounts — they may be a former family." : ""}`
                  : view === "UNLINKED"
                    ? "Every parent account has at least one child linked."
                    : data.allParents === 0
                      ? "No parent accounts yet — onboard parents from the Parent onboarding page."
                      : `No ${VIEW_PHRASE[view]}.`
                : `Showing ${first.toLocaleString()}–${last.toLocaleString()} of ${data.total.toLocaleString()} ${VIEW_PHRASE[view]}` +
                  `${q ? ` matching “${q}”` : ""}.`}
            </p>

            {data.items.length > 0 && (
              <ul className="divide-y rounded-lg border bg-card">
                {data.items.map((parent) => (
                  <li key={parent.id} className="grid gap-3 p-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
                    <div className="min-w-0">
                      <p className="flex flex-wrap items-center gap-2 font-medium">
                        {parent.name}
                        {parent.status !== "ACTIVE" && <Badge variant="outline">{parent.status.toLowerCase()}</Badge>}
                      </p>
                      <p className="truncate text-xs text-muted-foreground" title={parent.signInId}>
                        Sign-in: {parent.signInId}
                      </p>
                      <p className="truncate text-xs text-muted-foreground">
                        {parent.email ? (
                          <>Email: {parent.email}</>
                        ) : (
                          <span className="text-destructive">No email on file — cannot receive mail</span>
                        )}
                        {parent.phone && <> · {parent.phone}</>}
                      </p>
                    </div>
                    <div className="min-w-0">
                      {parent.children.length === 0 ? (
                        <p className="text-sm text-destructive">No child linked.</p>
                      ) : (
                        <ul className="space-y-1.5">
                          {parent.children.map((child) => (
                            <li key={child.id} className="flex flex-wrap items-baseline gap-x-2 text-sm">
                              {canSeeStudents ? (
                                <Link href={`/students/${child.id}`} className="font-medium text-primary hover:underline">
                                  {child.name}
                                </Link>
                              ) : (
                                <span className="font-medium">{child.name}</span>
                              )}
                              {child.relationship && (
                                <span className="text-xs text-muted-foreground">({child.relationship})</span>
                              )}
                              <span className="text-xs text-muted-foreground">
                                {[child.admissionNumber, child.className ?? "not in a class"].filter(Boolean).join(" · ")}
                              </span>
                              {child.status !== "ACTIVE" && <Badge variant="outline">{child.status.toLowerCase()}</Badge>}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}

            {pages > 1 && (
              <nav className="flex items-center justify-between text-sm" aria-label="Pages">
                {data.page > 1 ? (
                  <Link href={hrefWith({ page: data.page - 1 })} className={buttonVariants({ variant: "outline", size: "sm" })}>
                    ← Previous
                  </Link>
                ) : (
                  <span />
                )}
                <span className="text-muted-foreground">
                  Page {data.page} of {pages}
                </span>
                {data.page < pages ? (
                  <Link href={hrefWith({ page: data.page + 1 })} className={buttonVariants({ variant: "outline", size: "sm" })}>
                    Next →
                  </Link>
                ) : (
                  <span />
                )}
              </nav>
            )}
          </>
        )}
      </div>
    </AppShell>
  );
}
