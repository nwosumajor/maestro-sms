import type { CalendarWindowDto, AcademicSessionDto, CalendarEventDto, SchoolHolidayDto, Serialized } from "@sms/types";
import { hasPermission } from "@/lib/permissions";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { AppShell } from "@/components/shell/AppShell";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { dateTime, regionOf, shortDate } from "@/lib/format";
import { EventForm, type EditableEvent } from "@/components/calendar/EventForm";
import { EventActions } from "@/components/calendar/EventActions";
import { JoinMeetingLink } from "@/components/meeting/JoinMeetingLink";
import { PageHeader } from "@/components/shell/PageHeader";
import { requireModule } from "@/lib/module-gate";
import { MODULES } from "@sms/types";

export const dynamic = "force-dynamic";

type Ev = Serialized<CalendarEventDto>;
type Entry = {
  key: string; at: number; title: string; when: string; kind: "event" | "term" | "holiday"; staffOnly?: boolean;
  /** The event's video meeting, as the server chose to reveal it for this occurrence. */
  meeting?: Pick<Ev, "provider" | "joinUrl" | "joinOpen" | "joinOpensAt">;
  /** Present only when the server said THIS reader may change the event. */
  editable?: EditableEvent;
};

export default async function CalendarPage() {
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.CALENDAR);
  // Dates follow the SCHOOL's timezone, not the platform's.
  const region = regionOf(user);
  // Gate matches this section's AppShell nav entry ("event.read"), so the page
  // cannot be reached by URL by someone the nav hides it from.
  if (!hasPermission(user.permissions, "event.read")) redirect("/dashboard");
  const canWrite = hasPermission(user.permissions, "event.write");
  // The academic overlay (term boundaries + holidays) is class.read-gated; every
  // role that reaches the calendar holds it, but guard anyway so a missing grant
  // degrades to just events instead of failing the page.
  const canAcademic = hasPermission(user.permissions, "class.read");

  const [events, sessions, holidays] = await Promise.all([
    apiGet<Serialized<CalendarWindowDto>>("/events"),
    canAcademic ? apiGet<Serialized<AcademicSessionDto>[]>("/academic/sessions") : Promise.resolve(null),
    canAcademic ? apiGet<Serialized<SchoolHolidayDto>[]>("/academic/holidays") : Promise.resolve(null),
  ]);

  // One timeline: events + term begins/ends + holidays, sorted by date, from
  // yesterday onward so the page always opens on what's next.
  const cutoff = Date.now() - 86_400_000;
  const entries: Entry[] = [];
  for (const e of events?.items ?? []) {
    // THE OCCURRENCE, not the series. A repeating event arrives as one row per
    // occurrence, each carrying the same `startsAt` (the first one) — so this
    // used to stack a whole term of Monday assemblies on the first Monday, and
    // `e${e.id}` gave every one of them the same React key.
    const at = new Date(e.occurrenceStartsAt ?? e.startsAt);
    entries.push({
      key: `e${e.id}:${at.getTime()}`,
      at: at.getTime(),
      title: e.title,
      // An ALL-DAY event has no meaningful time — "Mid-term break, 00:00" reads
      // as a mistake — so it shows as a date, and a multi-day one says so.
      when: e.allDay
        ? e.occurrenceEndsAt && new Date(e.occurrenceEndsAt).toDateString() !== at.toDateString()
          ? `${shortDate(at.toISOString(), region)} — ${shortDate(String(e.occurrenceEndsAt), region)}`
          : shortDate(at.toISOString(), region)
        : dateTime(at.toISOString(), region),
      kind: "event",
      staffOnly: e.audience === "STAFF",
      meeting: e.provider ? { provider: e.provider, joinUrl: e.joinUrl, joinOpen: e.joinOpen, joinOpensAt: e.joinOpensAt } : undefined,
      editable:
        canWrite && e.canEdit
          ? {
              id: e.id, title: e.title, startsAt: e.startsAt, endsAt: e.endsAt, allDay: e.allDay,
              audience: e.audience, recurrence: e.recurrence, recurrenceUntil: e.recurrenceUntil,
              recurrenceDays: e.recurrenceDays, provider: e.provider,
            }
          : undefined,
    });
  }
  for (const s of sessions ?? []) {
    for (const t of s.terms) {
      if (t.startDate) entries.push({ key: `ts${t.id}`, at: new Date(t.startDate).getTime(), title: `${t.name} begins — ${s.name}`, when: shortDate(t.startDate, region), kind: "term" });
      if (t.endDate) entries.push({ key: `te${t.id}`, at: new Date(t.endDate).getTime(), title: `${t.name} ends — ${s.name}`, when: shortDate(t.endDate, region), kind: "term" });
    }
  }
  for (const h of holidays ?? []) {
    const span = h.startDate === h.endDate ? shortDate(h.startDate, region) : `${shortDate(h.startDate, region)} – ${shortDate(h.endDate, region)}`;
    entries.push({ key: `h${h.id}`, at: new Date(h.startDate).getTime(), title: h.name, when: span, kind: "holiday" });
  }
  const timeline = entries.filter((x) => x.at >= cutoff).sort((a, b) => a.at - b.at);

  const badge = (kind: Entry["kind"]) =>
    kind === "term" ? <Badge variant="secondary">Term</Badge> : kind === "holiday" ? <Badge variant="outline">Holiday</Badge> : null;

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="calendar" permissions={user.permissions}>
      <div className="space-y-6">
        <PageHeader title={<>Calendar</>} subtitle={<>Upcoming events, term boundaries and holidays.</>} />

        {canWrite && <EventForm />}

        {/* NO SILENT TRUNCATION. A calendar that has dropped events must not
            look like a calendar with none — which is exactly how the blank
            five-year calendar presented before the candidate filter was
            fixed. */}
        {events?.truncated && (
          <Alert variant="info">
            <AlertTitle>This window holds more than is shown</AlertTitle>
            <AlertDescription>
              Some events in this period are not on the list. Narrow the dates to see them all.
            </AlertDescription>
          </Alert>
        )}

        {timeline.length === 0 ? (
          <Alert variant="info"><AlertTitle>Nothing upcoming</AlertTitle><AlertDescription>No events, term dates or holidays ahead.</AlertDescription></Alert>
        ) : (
          <div className="space-y-2">
            {timeline.map((x) => (
              <Card key={x.key}>
                <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
                  <div>
                    <div className="font-medium">{x.title}</div>
                    <div className="text-sm text-muted-foreground">{x.when}</div>
                  </div>
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {x.meeting && <JoinMeetingLink {...x.meeting} />}
                    {badge(x.kind)}
                    {x.staffOnly && <Badge variant="outline">Staff only</Badge>}
                  </div>
                  {/* Its own flex child, so an open edit form takes a full row. */}
                  {x.editable && <EventActions event={x.editable} />}
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </div>
    </AppShell>
  );
}
