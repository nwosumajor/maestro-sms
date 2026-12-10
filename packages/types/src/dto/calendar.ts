// Calendar / school-events response DTO.
import type { CalendarKind } from "../calendar-kinds";

export interface CalendarEventDto {
  id: string;
  title: string;
  /**
   * The SERIES start. For a repeating event this is the first occurrence and
   * NOT the one being listed — read `occurrenceStartsAt` for that.
   */
  startsAt: Date;
  /**
   * THE DATE THIS ROW IS ACTUALLY ON.
   *
   * `GET /events` expands a repeating event into one row per occurrence inside
   * the requested window, and each row carries the whole series with this field
   * saying which occurrence it is. The DTO exposed only `startsAt`, so the
   * calendar page rendered every Monday assembly on the FIRST Monday — a term
   * of them stacked on one date, with a duplicated React key to match.
   *
   * Latent until now only because no screen could create a repeating event; the
   * form that fixes that is what surfaced this.
   */
  occurrenceStartsAt: Date;
  occurrenceEndsAt: Date | null;
  /** A whole day (or several), not a time — render it as a date. */
  allDay: boolean;
  audience: string;
  /** Optional video meeting platform (`MEETING_PROVIDERS`), or null. */
  provider: string | null;
  /**
   * The join link — ONLY while this occurrence's join window is open, or to the
   * event's creator. Otherwise null even when a link exists: the server decides,
   * so there is no client-side timer to get round.
   */
  joinUrl: string | null;
  joinOpen: boolean;
  joinOpensAt: Date | null;
  /** GENERAL | MEETING | EXAM | TEST (`EVENT_CATEGORIES`) — what colour it is. */
  category: string;
  /** May THIS caller edit or delete it (its creator, or the school's leadership)? */
  canEdit: boolean;
  /** The series' own end and repeat rule, so an edit form starts from what is stored. */
  endsAt: Date | null;
  description: string | null;
  recurrence: string;
  recurrenceUntil: Date | null;
  recurrenceDays: unknown;
}

/**
 * A window of the calendar, and whether anything was dropped getting it.
 *
 * The list used to be a bare array with two silent truncation points — the
 * candidate read and the occurrence expansion. That silence is what let a
 * five-year school's calendar return NOTHING while ten events sat inside the
 * window: a full page and a complete page were indistinguishable.
 */
export interface CalendarWindowDto {
  items: CalendarEventDto[];
  /** True when the window holds more than this response could carry. */
  truncated: boolean;
}

/**
 * One thing on one or more days of the month view.
 *
 * `date`/`endDate` are the SCHOOL's local days (`YYYY-MM-DD`), already
 * resolved on the server — a browser converting instants itself would put a
 * Lagos 00:30 exam on the previous day for anyone reading from London.
 */
export interface CalendarMonthItemDto {
  /** Stable within the response (source + id + day). */
  key: string;
  kind: CalendarKind;
  title: string;
  /** First school-local day it covers. */
  date: string;
  /** Last school-local day it covers (same as `date` for a one-day item). */
  endDate: string;
  /** "09:00" style, at the school; null for a whole-day item. */
  time: string | null;
  /** A second line: hall and seat, who the meeting is with, the term name. */
  detail: string | null;
  /** Where to act on it in the app (the exam board, the meetings page). */
  href: string | null;
  /**
   * The event AS STORED (the series, not this occurrence) when THIS reader may
   * edit or delete it — what the edit form starts from. Null otherwise.
   */
  editable: {
    id: string;
    title: string;
    startsAt: Date;
    endsAt: Date | null;
    allDay: boolean;
    audience: string;
    category: string;
    recurrence: string;
    recurrenceUntil: Date | null;
    recurrenceDays: unknown;
    provider: string | null;
  } | null;
}

/** A source that holds more in this month than the response carries. */
export interface CalendarMonthGapDto {
  kind: CalendarKind;
  shown: number;
  total: number;
  href: string | null;
}

/**
 * A month of the calendar: every kind this reader may see, already merged.
 *
 * Bounded by the MONTH, never by the school's age — each source reads one
 * month through its own scoped query, so a school ten years in costs what a
 * school ten days in does.
 */
export interface CalendarMonthDto {
  /** `YYYY-MM`. */
  month: string;
  /** The school's today, so the grid highlights the school's day, not the browser's. */
  today: string;
  items: CalendarMonthItemDto[];
  /** Kinds this month that hold MORE than shown — never silently short. */
  gaps: CalendarMonthGapDto[];  /** Kinds that could not be read this time — shown as such, never as "none". */
  unavailable: CalendarKind[];
}
