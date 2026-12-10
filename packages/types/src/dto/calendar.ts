// Calendar / school-events response DTO.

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
