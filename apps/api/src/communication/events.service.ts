import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@sms/db";
import { expandOccurrences, isStaffRoles } from "@sms/types";
import { MEETING_PROVIDERS, isMeetingJoinOpen, meetingJoinOpensAt, normalizeMeetingUrl } from "@sms/types";
import type { MeetingProvider } from "@sms/types";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
  type TenantTx,
} from "../integrity/integrity.foundation";
import { dateWindow } from "../common/status-filter";


/** Default calendar window when the caller doesn't name one. */
const DEFAULT_WINDOW_DAYS = 120;
/** How far before the window a one-off event may start and still overlap it. */
const MAX_EVENT_SPAN_MS = 30 * 86_400_000;
/** Hard cap on expanded occurrences so a wide window stays a bounded response. */
const MAX_EXPANDED = 1000;
// The candidate read's own bound, named so the truncation check cannot drift
// from the `take` it is checking against.
const CANDIDATE_CAP = 500;

type EventRow = {
  id: string;
  title: string;
  description: string | null;
  startsAt: Date;
  endsAt: Date | null;
  allDay: boolean;
  audience: string;
  category: string;
  createdById: string;
  recurrence: string;
  recurrenceUntil: Date | null;
  recurrenceDays: unknown;
  provider: string | null;
  joinUrl: string | null;
  createdAt: Date;
};

export interface EventInput {
  title: string;
  description?: string | null;
  startsAt: string;
  endsAt?: string | null;
  allDay?: boolean;
  audience?: "ALL" | "STAFF";
  /** GENERAL | MEETING | EXAM | TEST — drives the month view's colour. */
  category?: string;
  /** NONE | DAILY | WEEKLY | MONTHLY — one row describes the whole series. */
  recurrence?: string;
  recurrenceUntil?: string | null;
  /** WEEKLY only, e.g. ["MON","WED"]. Empty ⇒ the start date's own weekday. */
  recurrenceDays?: string[];
  /** Optional VIDEO meeting (staff meetings, parents evening). Server-validated. */
  provider?: string | null;
  joinUrl?: string | null;
}

/**
 * Who may EDIT or DELETE an event: whoever created it, or the school's
 * leadership. `event.write` alone is held by every TEACHER, and it let any
 * teacher delete the principal's speech day; a permission says you may write
 * events, not that you may rewrite everybody's. One rule for both doors.
 */
export const EVENT_MANAGER_ROLES: readonly string[] = ["principal", "school_admin", "junior_admin"];

export function mayChangeEvent(p: Pick<Principal, "userId" | "roles">, createdById: string): boolean {
  return createdById === p.userId || p.roles.some((r) => EVENT_MANAGER_ROLES.includes(r));
}

/** The one shape check for a create AND an edit, so the two cannot drift. */
function assertEventShape(input: Pick<EventInput, "startsAt" | "endsAt" | "recurrence" | "recurrenceUntil">) {
  const start = new Date(input.startsAt).getTime();
  if (input.endsAt && new Date(input.endsAt).getTime() < start) {
    throw new BadRequestException("The event ends before it starts");
  }
  if (input.recurrence && input.recurrence !== "NONE" && input.recurrenceUntil && new Date(input.recurrenceUntil).getTime() < start) {
    throw new BadRequestException("The repeat end date is before the first occurrence");
  }
}

@Injectable()
export class EventsService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  /**
   * Events visible to the caller in a window (STAFF-audience events are hidden
   * from families). RECURRING events are stored as ONE row and expanded here for
   * the window, so a weekly assembly never becomes forty rows. Each occurrence
   * carries the series id plus its own start/end.
   */
  async listEvents(p: Principal, opts: { from?: string; to?: string; range?: { from: Date; to: Date } } = {}) {
    // STAFF IS DECIDED BY EXCLUSION, not by a list kept here.
    //
    // This was an allow-list of six role names, and nine staff roles had been
    // added to the platform since it was written. Measured live on a
    // STAFF-audience event: teacher and school_admin saw it; head_teacher,
    // hr_manager, librarian, warden, driver and junior_admin did not — a staff
    // meeting invisible to the head teacher, who is a stage-1 approver in the
    // staff-request chain.
    const staff = isStaffRoles(p.roles);
    // Shared with every other dated list. This one refused correctly and said
    // "Invalid window"; two siblings said "Invalid date range" and "from/to
    // must be YYYY-MM-DD"; six more did not refuse at all. Three hand-rolled
    // right answers is the shape that precedes a fourth being forgotten.
    // `range` is the calendar month view's window, already resolved to the
    // SCHOOL's midnights; the query-string form is for the list.
    const asked = opts.range ?? dateWindow(opts.from, opts.to);
    const from = asked.from ?? new Date(Date.now() - 7 * 86_400_000);
    const to = asked.to ?? new Date(from.getTime() + DEFAULT_WINDOW_DAYS * 86_400_000);
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      // A row is a candidate when it starts before the window ends AND either
      // does not recur (its own end is in range) or its series may still reach
      // the window. Index-backed on (schoolId, startsAt).
      // A SERIES THAT HAS ENDED CANNOT REACH THIS WINDOW, and must not occupy a
      // candidate slot. The recurring branch had no lower bound at all — every
      // series ever created stayed a candidate for ever — and the page is
      // `startsAt ASC`, so the OLDEST dead series were fetched first and
      // `expandOccurrences` then returned nothing for each of them.
      //
      // Measured on a five-year secondary (600 weekly clubs, each run for one
      // academic year and ended, plus 10 real events inside the window):
      //
      //     600 dead series -> 0 occurrences   calendar BLANK
      //     495 dead series -> 5 occurrences   half the term missing, silently
      //     480 dead series -> 10 occurrences  correct
      //
      // The middle row is the dangerous one: a calendar that looks populated
      // and has quietly dropped half of what the school put in it.
      const candidateWhere = {
        startsAt: { lte: to },
        ...(staff ? {} : { audience: "ALL" as const }),
        OR: [
          { recurrence: "NONE", startsAt: { gte: new Date(from.getTime() - MAX_EVENT_SPAN_MS) } },
          {
            NOT: { recurrence: "NONE" },
            // Open-ended series always qualify; a bounded one only if it is
            // still running when the window opens.
            OR: [{ recurrenceUntil: null }, { recurrenceUntil: { gte: from } }],
          },
        ],
      };
      // One row past the cap, so truncation is DETECTED rather than assumed
      // absent — the defect above was invisible precisely because a full page
      // and a complete page looked identical.
      const fetched = (await tx.schoolEvent.findMany({
        where: candidateWhere,
        orderBy: { startsAt: "asc" },
        take: CANDIDATE_CAP + 1,
      })) as EventRow[];
      const truncated = fetched.length > CANDIDATE_CAP;
      const rows = truncated ? fetched.slice(0, CANDIDATE_CAP) : fetched;

      const out: Array<
        Omit<EventRow, "joinUrl"> & {
          occurrenceStartsAt: Date;
          occurrenceEndsAt: Date | null;
          joinUrl: string | null;
          joinOpen: boolean;
          joinOpensAt: Date | null;
          canEdit: boolean;
        }
      > = [];
      const clock = new Date();
      for (const e of rows) {
        const occurrences = expandOccurrences(
          {
            startsAt: e.startsAt,
            endsAt: e.endsAt,
            recurrence: e.recurrence,
            recurrenceUntil: e.recurrenceUntil,
            recurrenceDays: Array.isArray(e.recurrenceDays) ? (e.recurrenceDays as string[]) : [],
          },
          from,
          to,
        );
        for (const o of occurrences) {
          // THE LINK IS SENT ONLY WHILE IT IS LIVE — the meetings module's rule
          // (`isMeetingJoinOpen`), per OCCURRENCE so a weekly staff meeting opens
          // each week rather than for ever after the first. Outside the window the
          // browser is never told it; the creator always is, so they can check it.
          const open = !!e.joinUrl && isMeetingJoinOpen(o.startsAt, o.endsAt, clock);
          out.push({
            ...e,
            occurrenceStartsAt: o.startsAt,
            occurrenceEndsAt: o.endsAt,
            joinUrl: e.joinUrl && (open || e.createdById === p.userId) ? e.joinUrl : null,
            joinOpen: open,
            joinOpensAt: e.joinUrl ? meetingJoinOpensAt(o.startsAt) : null,
            canEdit: mayChangeEvent(p, e.createdById),
          });
        }
        if (out.length >= MAX_EXPANDED) break; // bounded response
      }
      out.sort((x, y) => x.occurrenceStartsAt.getTime() - y.occurrenceStartsAt.getTime());
      // Two places can drop something: the candidate read and the expansion.
      // Both are reported, because a calendar missing events must never look
      // like a calendar with none.
      return {
        items: out.slice(0, MAX_EXPANDED),
        truncated: truncated || out.length > MAX_EXPANDED,
      };
    });
  }

  /**
   * Validate an optional video link: a known provider AND a URL that survives the
   * shared validator (https + per-provider host allowlist), so a "Teams" event can
   * never be stored pointing at another domain. One without the other is a client
   * error, not a silently half-configured meeting.
   */
  private validateLink(provider?: string | null, joinUrl?: string | null): { provider: string | null; joinUrl: string | null } {
    const hasP = !!provider && provider.trim() !== "";
    const hasU = !!joinUrl && joinUrl.trim() !== "";
    if (!hasP && !hasU) return { provider: null, joinUrl: null };
    if (hasP !== hasU) throw new BadRequestException("A video meeting needs both a provider and a join link");
    if (!(MEETING_PROVIDERS as readonly string[]).includes(provider as string)) {
      throw new BadRequestException("Unknown meeting provider");
    }
    const url = normalizeMeetingUrl(provider as MeetingProvider, joinUrl as string);
    if (!url) throw new BadRequestException(`That is not a valid https ${provider} meeting link`);
    return { provider: provider as string, joinUrl: url };
  }

  async createEvent(p: Principal, input: EventInput) {
    assertEventShape(input);
    const link = this.validateLink(input.provider, input.joinUrl);
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const e = await tx.schoolEvent.create({
        data: {
          schoolId: p.schoolId,
          title: input.title,
          description: input.description ?? null,
          startsAt: new Date(input.startsAt),
          endsAt: input.endsAt ? new Date(input.endsAt) : null,
          allDay: input.allDay ?? false,
          audience: input.audience ?? "ALL",
          category: input.category ?? "GENERAL",
          createdById: p.userId,
          recurrence: input.recurrence ?? "NONE",
          recurrenceUntil: input.recurrenceUntil ? new Date(input.recurrenceUntil) : null,
          recurrenceDays: (input.recurrenceDays ?? []) as unknown as Prisma.InputJsonValue,
          // The VALIDATED link. It was validated and then left out of this
          // insert from the day the field was added, so every calendar meeting
          // created with a video link silently lost it.
          provider: link.provider,
          joinUrl: link.joinUrl,
        },
      });
      await this.audit.record(
        { actorId: p.userId, action: "event.create", entity: "school_event", entityId: e.id, schoolId: p.schoolId },
        tx,
      );
      return e;
    });
  }

  /**
   * Correct an event. A repeating event is ONE row, so an edit changes the
   * WHOLE series — the screen says so before saving.
   *
   * The video link is kept unless the edit names one: a link is hidden from
   * everyone but its creator outside the join window, so an administrator
   * correcting somebody else's typo never saw it and must not wipe it by
   * saving. `provider: null` (or "") is the explicit "no meeting any more".
   */
  async updateEvent(p: Principal, id: string, input: EventInput) {
    assertEventShape(input);
    const linkGiven = input.provider !== undefined || input.joinUrl !== undefined;
    const link = linkGiven ? this.validateLink(input.provider, input.joinUrl) : null;
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const e = await this.findChangeable(tx, p, id);
      const updated = await tx.schoolEvent.update({
        where: { id: e.id },
        data: {
          title: input.title,
          description: input.description ?? null,
          startsAt: new Date(input.startsAt),
          endsAt: input.endsAt ? new Date(input.endsAt) : null,
          allDay: input.allDay ?? false,
          audience: input.audience ?? "ALL",
          category: input.category ?? "GENERAL",
          recurrence: input.recurrence ?? "NONE",
          recurrenceUntil: input.recurrenceUntil ? new Date(input.recurrenceUntil) : null,
          recurrenceDays: (input.recurrenceDays ?? []) as unknown as Prisma.InputJsonValue,
          ...(link ? { provider: link.provider, joinUrl: link.joinUrl } : {}),
        },
      });
      await this.audit.record(
        {
          actorId: p.userId, action: "event.update", entity: "school_event", entityId: e.id, schoolId: p.schoolId,
          metadata: { byCreator: e.createdById === p.userId },
        },
        tx,
      );
      return updated;
    });
  }

  async deleteEvent(p: Principal, id: string) {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const e = await this.findChangeable(tx, p, id);
      await tx.schoolEvent.delete({ where: { id: e.id } });
      await this.audit.record(
        {
          actorId: p.userId, action: "event.delete", entity: "school_event", entityId: id, schoolId: p.schoolId,
          // The deleted row is gone; the trail keeps what it WAS.
          metadata: { title: e.title, startsAt: e.startsAt, byCreator: e.createdById === p.userId },
        },
        tx,
      );
      return { id, deleted: true };
    });
  }

  /**
   * The event, if the caller may change it. A STAFF-only event is invisible to
   * a family member, so for them it answers the same 404 as an unknown id; an
   * event they can SEE but did not create is a 403 that says whose it is to
   * change — the row is already on their screen, so hiding it would deny what
   * the product has shown.
   */
  private async findChangeable(tx: TenantTx, p: Principal, id: string) {
    const e = await tx.schoolEvent.findFirst({
      where: { id, ...(isStaffRoles(p.roles) ? {} : { audience: "ALL" as const }) },
      select: { id: true, title: true, startsAt: true, createdById: true },
    });
    if (!e) throw new NotFoundException("Event not found");
    if (!mayChangeEvent(p, e.createdById)) {
      throw new ForbiddenException("Only the person who added this event, or the school's leadership, can change it.");
    }
    return e;
  }
}
