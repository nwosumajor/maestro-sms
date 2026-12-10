// =============================================================================
// What a calendar day can hold, and what an event can be
// =============================================================================
// ONE list for the server that classifies, the legend that explains and the
// grid that colours — so a kind cannot be emitted that no legend names, or
// named that nothing emits (`Record<CalendarKind, …>` makes the second a
// compile error).
// =============================================================================

/** The kinds of thing the month view shows, each with its own colour. */
export const CALENDAR_KINDS = ["EVENT", "MEETING", "EXAM", "TEST", "HOLIDAY", "VACATION", "TERM"] as const;
export type CalendarKind = (typeof CALENDAR_KINDS)[number];

/** What a calendar EVENT may be typed as. Stored on `school_event.category`. */
export const EVENT_CATEGORIES = ["GENERAL", "MEETING", "EXAM", "TEST"] as const;
export type EventCategory = (typeof EVENT_CATEGORIES)[number];

export const EVENT_CATEGORY_LABELS: Record<EventCategory, string> = {
  GENERAL: "General",
  MEETING: "Meeting",
  EXAM: "Exam",
  TEST: "Test",
};

/** The kind an event of this category is drawn as. */
export function kindOfEventCategory(category: string | null | undefined): CalendarKind {
  switch (category) {
    case "MEETING": return "MEETING";
    case "EXAM": return "EXAM";
    case "TEST": return "TEST";
    default: return "EVENT";
  }
}

/** Legend wording — also the text a colour-blind reader relies on. */
export const CALENDAR_KIND_LABELS: Record<CalendarKind, string> = {
  EVENT: "Event",
  MEETING: "Meeting",
  EXAM: "Exam",
  TEST: "Test",
  HOLIDAY: "Holiday",
  VACATION: "Vacation",
  TERM: "Term date",
};
