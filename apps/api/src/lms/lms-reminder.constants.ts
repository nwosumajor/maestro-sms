export const LMS_REMINDER_QUEUE = "lms-reminders";
export const LMS_REMINDER_JOB = "lms-release-and-deadline-notices";
export const LMS_REMINDER_SCHEDULER_ID = "lms-reminders-quarter-hourly";
/** Every fifteen minutes: a scheduled lesson is VISIBLE at its release time
 *  regardless (that is decided when it is read), and this is only the notice
 *  — but a "now available" that lands an hour late reads as broken. */
export const DEFAULT_LMS_REMINDER_CRON = "*/15 * * * *";
/** Items handled per kind per run. Each is a claim plus one message per
 *  recipient; a class of 40 with guardians is ~120 enqueues. */
export const LMS_REMINDER_BATCH = 300;
/** "Due soon" is the 24 hours before the deadline. */
export const DUE_SOON_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Overdue notices only for deadlines missed in the last week: a sweep that
 *  was down for a month must not tell families about work from last month as
 *  if it were news. */
export const OVERDUE_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
