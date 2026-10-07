export const ATTACHMENT_RETENTION_QUEUE = "workflow-attachment-retention";
export const ATTACHMENT_RETENTION_JOB = "remove-expired-approval-attachments";
export const ATTACHMENT_RETENTION_SCHEDULER_ID = "workflow-attachment-retention-daily";
/** Daily at 04:40 UTC, after the abandoned-upload sweep. */
export const DEFAULT_ATTACHMENT_RETENTION_CRON = "40 4 * * *";
