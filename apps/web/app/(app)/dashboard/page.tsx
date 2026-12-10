import type {
  AnalyticsOverviewDto,
  CalendarEventDto,
  CalendarWindowDto,
  DashboardSummaryDto,
  GamesAnalyticsDto,
  StorageUsagePageDto,
  NotificationInboxDto,
  PlatformAnalyticsDto,
  Serialized,
} from "@sms/types";
// A VALUE import: the neighbours pass module keys as bare strings, and a typo
// there silently returns false — the figure would simply never be fetched.
import { MODULES } from "@sms/types";
import { moduleLabel } from "@/lib/module-gate";
import Link from "next/link";
import {
  BellIcon,
  BookOpenIcon,
  CalendarCheckIcon,
  CalendarDaysIcon,
  ClipboardCheckIcon,
  CreditCardIcon,
  FolderIcon,
  Gamepad2Icon,
  GraduationCapIcon,
  MessageSquareIcon,
  MonitorCheckIcon,
  AwardIcon,
  BriefcaseIcon,
  UsersIcon,
  type LucideIcon,
} from "lucide-react";
import { auth } from "@/lib/auth";
import { hasPermission, type Permission } from "@/lib/permissions";
import { apiGet } from "@/lib/api";
import { AppShell } from "@/components/shell/AppShell";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { money, regionOf, shortDate, type DisplayRegion } from "@/lib/format";
import { PageHeader } from "@/components/shell/PageHeader";
import { PlatformAnalytics } from "@/components/operator/PlatformAnalytics";
import { StorageAnalytics } from "@/components/operator/StorageAnalytics";
import { readForCard } from "@/lib/card-read";
import { GamesAnalytics } from "@/components/operator/GamesAnalytics";

export const dynamic = "force-dynamic";

type Overview = Serialized<AnalyticsOverviewDto>;
type Inbox = Serialized<NotificationInboxDto>;
type Ev = Serialized<CalendarEventDto>;

// =============================================================================
// The role console — "today's page of the register".
// One signature element (the ruled day-ledger header with the red margin rule);
// everything below stays calm: a ledger KPI strip, the role's real quick
// actions, and two live feeds. All data reads are null-safe: a missing
// permission renders a smaller console, never an error.
// =============================================================================

// Deterministic Lagos-time formatting (matches the app's pinned-TZ convention).
const lagosNow = () => new Date();
const HOUR_FMT = new Intl.DateTimeFormat("en-NG", { hour: "numeric", hour12: false, timeZone: "Africa/Lagos" });
const DAY_FMT = new Intl.DateTimeFormat("en-NG", {
  weekday: "long",
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "Africa/Lagos",
});

function greeting(): string {
  const h = Number(HOUR_FMT.format(lagosNow()));
  if (h < 12) return "Good morning";
  if (h < 17) return "Good afternoon";
  return "Good evening";
}

/** Compact relative time for the activity feed ("4h ago"). */
function ago(iso: string, region: DisplayRegion): string {
  const ms = Date.now() - new Date(iso).getTime();
  const m = Math.max(1, Math.floor(ms / 60_000));
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return d < 7 ? `${d}d ago` : shortDate(iso, region);
}

// Notification-type severity dot — matches the inbox's own colour language.
function typeDot(type: string): string {
  if (/ABSENCE|ALERT|OVERDUE|REJECT/i.test(type)) return "bg-severity-high-fg";
  if (/PAYMENT|RECEIPT|AWARD|APPROVED|SCHOLARSHIP/i.test(type)) return "bg-brand2";
  return "bg-primary";
}

/**
 * A KPI tile. `href` is OPTIONAL, and that is the point.
 *
 * The figure and the door are separate questions. A bursar legitimately sees
 * "Students 901 — on the register": it is the roll their invoices are raised
 * against. They may not open the student records behind it. Linking anyway gave
 * them a tile that bounced straight back to this page.
 *
 * So the number stays and the link goes. Removing the tile instead would hide a
 * figure the role is entitled to; keeping the link made a promise the next page
 * refuses.
 */
function Stat({ label, value, sub, href }: { label: string; value: string; sub?: string; href?: string }) {
  const inner = (
    <>
      <p className="eyebrow text-[0.62rem]">{label}</p>
      <p className="tnum mt-1.5 font-display text-[1.7rem] font-semibold leading-none tracking-tight text-foreground">
        {value}
      </p>
      <p className="mt-1.5 text-xs text-muted-foreground">
        {sub ?? " "}
        {href && (
          <span aria-hidden className="ml-1 inline-block translate-x-0 text-primary opacity-0 transition-all group-hover:translate-x-0.5 group-hover:opacity-100">
            &rarr;
          </span>
        )}
      </p>
    </>
  );
  const className = "group flex-1 basis-40 border-border/60 px-5 py-4 transition-colors";
  return href ? (
    <Link href={href} className={`${className} hover:bg-muted/40`}>
      {inner}
    </Link>
  ) : (
    <div className={className}>{inner}</div>
  );
}

function Action({ icon: Icon, label, href, hint }: { icon: LucideIcon; label: string; href: string; hint: string }) {
  return (
    <Link
      href={href}
      className="group flex items-center gap-3 rounded-xl border border-border/70 bg-card p-3.5 shadow-card transition-all hover:-translate-y-0.5 hover:border-primary/40 hover:shadow-elevated"
    >
      <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary transition-colors group-hover:bg-primary group-hover:text-primary-foreground">
        <Icon className="h-5 w-5" aria-hidden />
      </span>
      <span className="min-w-0">
        <span className="block truncate text-sm font-semibold tracking-tight">{label}</span>
        <span className="block truncate text-xs text-muted-foreground">{hint}</span>
      </span>
    </Link>
  );
}

export default async function DashboardPage({ searchParams }: { searchParams: { fresh?: string; notInPlan?: string } }) {
  const session = await auth();
  const user = session!.user;
  // Dates follow the SCHOOL's timezone, not the platform's.
  const region = regionOf(user);
  const can = (p: Parameters<typeof hasPermission>[1]) => hasPermission(user.permissions, p);
  const mod = (m: string) => !user.modules || user.modules.includes(m);
  const firstName = (user.name ?? "there").split(" ")[0];

  // The platform owner has no tenant data — their console is the cross-tenant
  // business overview (management lives on the Operator console).
  if (can("platform.tenants.read")) {
    // Each card's read is caught ON ITS OWN (readForCard): awaited together
    // raw, one failing read threw into the error boundary and blanked the
    // whole dashboard, the other card included.
    const [analytics, games, storage] = await Promise.all([
      // `?fresh=` comes from the Refresh button: recompute rather than serve the
      // copy, which can be up to a minute old.
      readForCard(apiGet<Serialized<PlatformAnalyticsDto>>(searchParams.fresh ? "/operator/analytics?fresh=1" : "/operator/analytics")),
      readForCard(apiGet<Serialized<GamesAnalyticsDto>>("/operator/games-analytics")),
      // Two orders of ONE cached ranking (the storage page's), so this card
      // adds no aggregate of its own.
      readForCard(
        Promise.all([
          apiGet<Serialized<StorageUsagePageDto>>("/operator/storage"),
          apiGet<Serialized<StorageUsagePageDto>>("/operator/storage?sort=perStudent"),
        ]).then(([bySize, byPerStudent]) => (bySize && byPerStudent ? { bySize, byPerStudent } : null)),
      ),
    ]);
    return (
      <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="dashboard" permissions={user.permissions}>
        <div className="space-y-6">
          <PageHeader
            eyebrow={DAY_FMT.format(lagosNow())}
            title={<>{greeting()}, {firstName}.</>}
            subtitle={<>Business health across every customer school — management lives on the Operator console.</>}
            actions={<Link href="/operator"><Button variant="outline">Operator console →</Button></Link>}
          />
          <PlatformAnalytics read={analytics} region={region} />
          <StorageAnalytics read={storage} region={region} />
          <GamesAnalytics read={games} />
        </div>
      </AppShell>
    );
  }

  // Role console data — every read is optional; nulls shrink the page gracefully.
  //
  // The tile COUNTS come from one summary endpoint that counts in SQL. This page
  // used to pull /workflows and /classes/mine in full and count them here, which
  // shipped hundreds of rows to render two numbers — and got the approvals figure
  // WRONG, because /workflows caps at its list page, so anything past that cap was
  // silently missing from the count.
  //
  // The two lists below are fetched only as far as they are DISPLAYED: six inbox
  // rows, and events windowed from yesterday by the server rather than fetched wide
  // and filtered here.
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString().slice(0, 10);
  // NOT ASKED FOR WHAT THIS SCHOOL DOES NOT HAVE.
  //
  // ANALYTICS is a PREMIUM add and this dashboard is always-on, so on the entry
  // tier `/analytics/overview` answered 404 — and `apiGet` returns null for a
  // 404 exactly as it does for a network failure. The page read that as "the
  // fetch failed" and showed the amber "Some figures could not be loaded …
  // Reload to try again" banner to EVERY STANDARD school, permanently, about a
  // module they never bought. Reloading could never help.
  //
  // Worse than noise: that banner is how a PREMIUM school learns a figure is
  // genuinely missing. Showing it forever to the tier with the most schools is
  // how it stops being read anywhere — the same argument this codebase makes
  // about repeating an alert on the one day it matters.
  const hasAnalytics = mod(MODULES.ANALYTICS);
  const [overview, summary, inbox, events] = await Promise.all([
    hasAnalytics ? apiGet<Overview>("/analytics/overview") : Promise.resolve(null),
    apiGet<Serialized<DashboardSummaryDto>>("/dashboard/summary"),
    apiGet<Inbox>("/notifications?limit=6"),
    apiGet<Serialized<CalendarWindowDto>>(`/events?from=${since}`),
  ]);

  // apiGet returns null for ANY failure — a network error, an expired token, a
  // 5xx. /dashboard/summary has no permission gate and always returns an
  // object, so null here can only mean the fetch failed; it is never a
  // legitimate empty. That distinction matters because these figures used to
  // fall back to 0, and "Approvals 0 — nothing pending" is a work queue
  // reporting itself as clear. An approver who reads that stops looking.
  const summaryFailed = summary === null;
  // Only a school that HAS analytics can have failed to load it. Without this
  // the distinction the whole block is built on — "could not ask" versus
  // "nothing there" — is lost for the tier that cannot ask at all.
  const overviewFailed = hasAnalytics && overview === null;
  const someFiguresMissing = summaryFailed || overviewFailed;

  const pending = summary?.pendingApprovals ?? 0;
  const classCount = summary?.classes ?? 0;
  const unread = summary?.unreadNotifications ?? inbox?.unread ?? 0;
  /** An unread figure is only unknown if BOTH sources failed. */
  const unreadUnknown = summaryFailed && inbox === null;
  /** "—" reads as "not known"; 0 reads as "none", and they are not the same. */
  const num = (value: number, unknown: boolean) => (unknown ? "—" : String(value));
  const recent = (inbox?.items ?? []).slice(0, 6);
  const upcoming = (events?.items ?? [])
    .sort((a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime())
    .slice(0, 5);

  // --- KPI strip: pick the four figures this role actually steers by ---------
  const isFamily = overview?.scope === "family";
  const att = overview?.attendance?.ratePct;
  const stats: { label: string; value: string; sub?: string; href?: string }[] = [];
  /** A destination, but only for someone who may open it. Every tile below goes
   *  through this, so a new one cannot quietly link somewhere refused. */
  const linkIf = (perm: Permission, href: string) => (can(perm) ? href : undefined);
  if (overview?.operations?.students != null)
    stats.push({
      label: "Students",
      value: overview.operations.students.toLocaleString(),
      sub: "on the register",
      href: linkIf("student.profile.read", "/students"),
    });
  if (classCount > 0 || can("class.read"))
    stats.push({
      label: isFamily ? "Classes" : "My classes",
      value: num(classCount, summaryFailed),
      sub: summaryFailed ? "could not be loaded" : "this session",
      href: linkIf("class.read", "/classes"),
    });
  if (att != null)
    stats.push({
      label: "Attendance",
      value: `${att}%`,
      sub: isFamily ? "your record" : "school-wide",
      href: linkIf("attendance.read", "/attendance"),
    });
  if (overview?.fees && can("fee.read")) {
    // THE SCHOOL'S OWN CURRENCY. Bare `money()` falls back to the platform's,
    // so every school's headline fee figure on the first screen after login was
    // printed in naira. `overview.fees.*` are the school-currency figures; any
    // other currency the ledger holds is named in the subtitle rather than
    // folded into the number, because there is no rate here to fold it with.
    const f = overview.fees;
    const other = f.byCurrency.filter((b) => b.currency !== f.currency && b.outstandingMinor !== 0);
    stats.push({
      label: "Fees outstanding",
      value: money(f.outstandingMinor, f.currency),
      sub:
        `${money(f.collectedMinor, f.currency)} collected` +
        (other.length > 0 ? ` · also ${other.map((b) => money(b.outstandingMinor, b.currency)).join(" · ")}` : ""),
      href: linkIf("fee.read", "/fees"),
    });
  }
  if (overview?.grades?.averagePct != null && isFamily)
    stats.push({
      label: "Grade average",
      value: `${overview.grades.averagePct}%`,
      sub: "published results",
      href: linkIf("grade.read", "/gradebook"),
    });
  if (can("workflow.read"))
    stats.push({
      label: "Approvals",
      value: num(pending, summaryFailed),
      sub: summaryFailed ? "could not be loaded" : "awaiting review",
      href: linkIf("workflow.read", "/workflows"),
    });
  stats.push({
    label: "Unread",
    value: num(unread, unreadUnknown),
    sub: unreadUnknown ? "could not be loaded" : "in your inbox",
    href: linkIf("notification.read", "/notifications"),
  });
  const kpis = stats.slice(0, 4);

  // --- Waiting for your review: the maker-checker queues OUTSIDE /workflows --
  // Parent onboarding, student import and class promotion keep their own batch
  // tables, so the Approvals tile above (a count of workflow requests) never
  // included them and a file of parents could wait unseen until somebody
  // happened to open /admin/parents. The API returns only the queues this
  // reader may approve, counting only batches somebody ELSE raised.
  const REVIEW_QUEUES = {
    PARENT_ONBOARDING: { label: "Parent onboarding", noun: "request", href: "/admin/parents", module: MODULES.SIS },
    STUDENT_IMPORT: { label: "Student import", noun: "upload", href: "/admin/import", module: null },
    CLASS_PROMOTION: { label: "Class promotion", noun: "batch", href: "/classes", module: MODULES.LMS },
  } as const;
  const reviews = (summary?.pendingReviews ?? [])
    .filter((r) => r.count > 0)
    .map((r) => ({ ...r, ...REVIEW_QUEUES[r.kind] }))
    // Do not offer a destination the plan does not include.
    .filter((r) => r.module === null || mod(r.module));

  // --- Quick actions: the role's real daily tasks (permission + module gated) --
  const actions: { icon: LucideIcon; label: string; href: string; hint: string; show: boolean }[] = [
    { icon: CalendarCheckIcon, label: "Take the register", href: "/attendance", hint: "Mark today's attendance", show: can("attendance.write") },
    { icon: GraduationCapIcon, label: "Record grades", href: "/gradebook", hint: "Scores & term results", show: can("grade.write") },
    { icon: ClipboardCheckIcon, label: "Review approvals", href: "/workflows", hint: summaryFailed ? "Open to check" : pending ? `${pending} waiting on you` : "Nothing pending", show: can("workflow.review") || can("workflow.review.head") || can("workflow.review.hr") || can("workflow.review.principal") },
    { icon: CreditCardIcon, label: can("fee.manage") ? "Manage fees" : "Pay fees", href: "/fees", hint: can("fee.manage") ? "Invoices & payments" : "Invoices & receipts", show: can("fee.read") && mod("fees") },
    { icon: BookOpenIcon, label: "My classes", href: "/classes", hint: "Lessons, quizzes & forums", show: can("class.read") && mod("lms") },
    { icon: MonitorCheckIcon, label: "CBT exams", href: "/cbt", hint: can("cbt.manage") ? "Author & schedule" : "Sit your exams", show: (can("cbt.manage") || can("cbt.take")) && mod("cbt") },
    { icon: AwardIcon, label: "Scholarships", href: "/scholarships", hint: "Requests & decisions", show: can("scholarship.apply") || can("scholarship.read") || can("workflow.review.principal") },
    { icon: BriefcaseIcon, label: "HR & payroll", href: "/hr", hint: "Staff records & runs", show: can("hr.read") && mod("hr") },
    { icon: UsersIcon, label: "My children", href: "/family", hint: "Profiles & progress", show: can("family.read") },
    { icon: MessageSquareIcon, label: "Messages", href: "/messages", hint: "Write to the school", show: can("message.read") && mod("messaging") },
    { icon: FolderIcon, label: "Documents", href: "/documents", hint: "Report cards & receipts", show: can("document.read") && mod("documents") },
    { icon: Gamepad2Icon, label: "Games", href: "/games", hint: "Learn through play", show: can("game.leaderboard.read") && mod("games") },
  ].filter((a) => a.show);

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="dashboard" permissions={user.permissions}>
      <div className="space-y-6">
        {/* Where `requireModule` sends a typed or bookmarked URL for a section
            the school's plan does not include — said, not a silent bounce. */}
        {moduleLabel(searchParams.notInPlan) && (
          <p role="status" className="rounded-md border border-border bg-muted/50 px-3 py-2 text-sm">
            <strong>{moduleLabel(searchParams.notInPlan)}</strong> is not part of your school&rsquo;s plan, so that page
            is not available. A school administrator can upgrade the plan, or add the module where it is sold separately, from <span className="font-medium">Billing</span>.
          </p>
        )}
        {/* ---- The day-ledger header: today's page of the register ---------- */}
        <PageHeader
          eyebrow={DAY_FMT.format(lagosNow())}
          title={<>{greeting()}, {firstName}.</>}
          subtitle={
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <span className="font-medium text-foreground/80">{user.schoolName}</span>
              <span aria-hidden className="hidden h-3.5 w-px bg-border sm:block" />
              <span className="flex flex-wrap gap-1.5">
                {user.roles.map((r) => (
                  <span
                    key={r}
                    className="rounded-full border border-primary/25 bg-primary/8 px-2.5 py-0.5 text-xs font-medium capitalize text-primary"
                  >
                    {r.replaceAll("_", " ")}
                  </span>
                ))}
              </span>
            </span>
          }
        >
          {/* A tile driven by `overview` simply VANISHES when that fetch fails,
              which is quieter than a wrong number but still leaves somebody
              reading a dashboard that is missing the figure they came for. Say
              it once, here, rather than letting absence speak. */}
          {someFiguresMissing && (
            <p className="mb-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-700/60 dark:bg-amber-950/40 dark:text-amber-200">
              Some figures could not be loaded, so they are shown as “—” or left out. Reload to try again — this is not
              a report that everything is at zero.
            </p>
          )}

          {/* ---- Ledger KPI strip -------------------------------------------- */}
          {kpis.length > 0 && (
            <div className="flex flex-wrap">
              {kpis.map((s) => (
                <Stat key={s.label} {...s} />
              ))}
            </div>
          )}
        </PageHeader>

        {/* ---- Waiting for your review (non-workflow approval queues) ------- */}
        {reviews.length > 0 && (
          <section
            aria-label="Waiting for your review"
            className="rounded-lg border border-amber-300 bg-amber-50 p-4 dark:border-amber-700/60 dark:bg-amber-950/40"
          >
            <p className="eyebrow mb-2 text-amber-900 dark:text-amber-200">Waiting for your review</p>
            <ul className="space-y-2">
              {reviews.map((r) => (
                <li key={r.kind}>
                  <Link
                    href={r.href}
                    className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 rounded-md px-2 py-1.5 text-sm hover:bg-amber-100/70 dark:hover:bg-amber-900/30"
                  >
                    <span>
                      <span className="font-medium text-foreground">{r.label}</span>
                      <span className="text-amber-900 dark:text-amber-200">
                        {" "}
                        — {r.count} {r.noun}
                        {r.count === 1 ? "" : "s"} pending approval
                      </span>
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {r.oldestAt ? `oldest raised ${shortDate(r.oldestAt, region)} · ` : ""}Review →
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* ---- Quick actions ------------------------------------------------ */}
        {actions.length > 0 && (
          <section aria-label="Quick actions">
            <p className="eyebrow mb-2.5">Quick actions</p>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {actions.slice(0, 6).map((a) => (
                <Action key={a.href} icon={a.icon} label={a.label} href={a.href} hint={a.hint} />
              ))}
            </div>
          </section>
        )}

        {/* ---- Feeds: recent activity + upcoming events --------------------- */}
        <div className="grid gap-4 lg:grid-cols-5">
          <Card className="lg:col-span-3">
            <CardHeader className="flex-row items-center justify-between space-y-0 pb-3">
              <CardTitle className="text-base">Recent activity</CardTitle>
              <Link href="/notifications" className="text-xs font-medium text-primary hover:underline">
                Inbox{unread > 0 ? ` (${unread})` : ""} →
              </Link>
            </CardHeader>
            <CardContent>
              {recent.length === 0 ? (
                <div className="flex items-center gap-3 rounded-lg border border-dashed border-border px-4 py-6 text-sm text-muted-foreground">
                  <BellIcon className="h-4 w-4 shrink-0" aria-hidden />
                  All caught up — receipts, absences, approvals and announcements will appear here.
                </div>
              ) : (
                <ul className="divide-y divide-border/60">
                  {recent.map((n) => (
                    <li key={n.id} className="flex items-start gap-3 py-2.5 first:pt-0 last:pb-0">
                      <span aria-hidden className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${typeDot(n.type)} ${n.readAt ? "opacity-30" : ""}`} />
                      <span className="min-w-0 flex-1">
                        <span className={`block truncate text-sm ${n.readAt ? "text-muted-foreground" : "font-medium"}`}>{n.title}</span>
                        <span className="block truncate text-xs text-muted-foreground">{n.body}</span>
                      </span>
                      <span className="tnum shrink-0 pt-0.5 text-xs text-muted-foreground/70">{ago(n.createdAt, region)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          <Card className="lg:col-span-2">
            <CardHeader className="flex-row items-center justify-between space-y-0 pb-3">
              <CardTitle className="text-base">Upcoming</CardTitle>
              <Link href="/calendar" className="text-xs font-medium text-primary hover:underline">Calendar →</Link>
            </CardHeader>
            <CardContent>
              {upcoming.length === 0 ? (
                <div className="flex items-center gap-3 rounded-lg border border-dashed border-border px-4 py-6 text-sm text-muted-foreground">
                  <CalendarDaysIcon className="h-4 w-4 shrink-0" aria-hidden />
                  No upcoming events on the school calendar.
                </div>
              ) : (
                <ul className="space-y-2.5">
                  {upcoming.map((e) => {
                    const d = new Date(e.startsAt);
                    return (
                      <li key={e.id} className="flex items-center gap-3">
                        <span className="grid h-11 w-11 shrink-0 place-items-center rounded-lg border border-border/70 bg-background text-center leading-none">
                          <span>
                            <span className="tnum block text-sm font-semibold">{d.getDate()}</span>
                            <span className="eyebrow block text-[0.5rem]">
                              {d.toLocaleString("en-NG", { month: "short", timeZone: "Africa/Lagos" })}
                            </span>
                          </span>
                        </span>
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-medium">{e.title}</span>
                          <span className="block text-xs capitalize text-muted-foreground">
                            {e.audience.toLowerCase()} · {shortDate(e.startsAt, region)}
                          </span>
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </CardContent>
          </Card>
        </div>

        {/* ---- Access footer (replaces the raw permission dump) ------------- */}
        <p className="text-xs text-muted-foreground">
          Your menu shows exactly what your role can use — the server re-checks every action.{" "}
          <Link href="/help" className="font-medium text-primary hover:underline">Read your role&apos;s guide →</Link>
        </p>
      </div>
    </AppShell>
  );
}
