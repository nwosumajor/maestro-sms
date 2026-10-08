export const CV_RETENTION_QUEUE = "applicant-cv-retention";
export const CV_RETENTION_JOB = "remove-expired-applicant-cvs";
export const CV_RETENTION_SCHEDULER_ID = "applicant-cv-retention-daily";
/** Daily at 04:50 UTC, after the approval-attachment sweep. */
export const DEFAULT_CV_RETENTION_CRON = "50 4 * * *";
