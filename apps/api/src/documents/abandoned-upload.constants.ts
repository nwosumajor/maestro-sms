export const ABANDONED_UPLOAD_QUEUE = "documents-abandoned-uploads";
export const ABANDONED_UPLOAD_JOB = "remove-abandoned-uploads";
export const ABANDONED_UPLOAD_SCHEDULER_ID = "documents-abandoned-uploads-daily";
/** Daily at 04:20 UTC, clear of the other nightly sweeps. */
export const DEFAULT_ABANDONED_UPLOAD_CRON = "20 4 * * *";
