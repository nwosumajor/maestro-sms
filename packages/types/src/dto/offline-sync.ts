// The school's offline-sync report (`GET /admin/offline-sync`).
//
// Built from `offline_submission`: one row per item a staff device sent from
// its OFFLINE QUEUE (only the outbox sends an Idempotency-Key, so an ordinary
// online save is never here). Kept 30 days by the retention sweep. Work still
// waiting on a device is NOT here and cannot be — the server has not received
// it — and the page says so.

/** What the server did with an item when it arrived. */
export type OfflineSyncOutcome = "ACCEPTED" | "REFUSED" | "PROCESSING";

export const OFFLINE_SYNC_VIEWS = ["all", "refused", "processing"] as const;
export type OfflineSyncView = (typeof OFFLINE_SYNC_VIEWS)[number];

/** How long the report reaches back — the retention sweep's window. */
export const OFFLINE_SYNC_REPORT_DAYS = 30;
/** A claim still PENDING after this is a send that never finished. */
export const OFFLINE_SYNC_STUCK_MINUTES = 5;
export const OFFLINE_SYNC_PAGE_SIZE = 50;

export interface OfflineSyncRowDto {
  id: string;
  userId: string;
  /** Null only if the account no longer exists. */
  userName: string | null;
  /** "Class register", "Staff clock-in", … from the route it was sent to. */
  kind: string;
  /** What the person saw in their own queue; null for older rows. */
  label: string | null;
  /** When the work was done on the device; null for older rows. */
  recordedAt: Date | null;
  /** When it reached the server. */
  arrivedAt: Date;
  /** arrivedAt - recordedAt, whole minutes; null when recordedAt is unknown. */
  delayMinutes: number | null;
  outcome: OfflineSyncOutcome;
  /** The server's words, for a REFUSED item only. */
  reason: string | null;
}

export interface OfflineSyncPersonDto {
  userId: string;
  userName: string | null;
  lastSentAt: Date;
  sent: number;
  refused: number;
}

export interface OfflineSyncReportDto {
  /** Whole-window figures, independent of the view and page below. */
  summary: {
    sent: number;
    accepted: number;
    refused: number;
    /** PENDING for longer than OFFLINE_SYNC_STUCK_MINUTES. */
    stuck: number;
    people: number;
    since: Date;
  };
  view: OfflineSyncView;
  /** Narrowed to one person, when asked. */
  userId: string | null;
  rows: OfflineSyncRowDto[];
  /** Rows matching the view (and person) — not the page. */
  total: number;
  page: number;
  pageSize: number;
  /** Who sent offline work in the window, most recent first. */
  people: OfflineSyncPersonDto[];
  /** True when more people sent than `people` holds. */
  peopleTruncated: boolean;
}
