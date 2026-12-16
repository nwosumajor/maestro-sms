// =============================================================================
// The school's OFFLINE-SYNC report — what staff devices sent from the offline
// queue, and what the server did with it.
// =============================================================================
// WHY: a refused offline item (a register too old to file, a mark that moved
// on the server while the device was away) was known ONLY to the device that
// sent it. If its owner ignored the warning, nobody else ever learned of it.
// The server already keeps one row per offline send (`offline_submission`, the
// replay guard — only the OUTBOX sends a key, so an ordinary online save is
// never in it), with its outcome, for 30 days. This reads that.
//
// WHAT IT CANNOT SHOW: work still WAITING on a device. The server has not
// received it; the page says so rather than implying an empty queue.
//
// Scope: the caller's school only (RLS on the table; the route needs
// `offline.sync.read`, principal / school_admin). Read-only — nothing here
// can send, resend or discard another person's work. Audited.
//
// Bounded for years: the table is cleared at 30 days; the page is a SQL page
// with a total, the summary one aggregate, the people list a capped group.
// =============================================================================
import { Inject, Injectable } from "@nestjs/common";
import {
  OFFLINE_SYNC_PAGE_SIZE,
  OFFLINE_SYNC_REPORT_DAYS,
  OFFLINE_SYNC_STUCK_MINUTES,
  type OfflineSyncOutcome,
  type OfflineSyncReportDto,
  type OfflineSyncView,
} from "@sms/types";
import type { Prisma } from "@sms/db";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantDatabase,
} from "../integrity/integrity.foundation";

/**
 * Every route the offline queue sends to, in words a principal reads. Kept
 * beside the report and checked against the source: a route that takes an
 * Idempotency-Key and has no entry fails `every-offline-route-has-a-name`.
 */
export const OFFLINE_ROUTE_KINDS: Record<string, string> = {
  "POST /classes/:classId/attendance": "Class register",
  "POST /members/scan/:code": "ID card scan",
  "POST /hr/attendance/clock-in": "Staff clock-in",
  "POST /hr/attendance/clock-out": "Staff clock-out",
  "POST /term-results": "Marks",
  "POST /admin/students/import": "Student registration",
  "POST /cbt/sittings/:id/sync": "CBT exam answers",
  "POST /scholarships/sittings/:id/sync": "Scholarship exam answers",
};

export const kindOf = (route: string): string => OFFLINE_ROUTE_KINDS[route] ?? route;

const PEOPLE_CAP = 200;

/** The server's own words from a stored refusal, never the whole body. */
export function reasonOf(response: unknown): string | null {
  if (!response || typeof response !== "object") return typeof response === "string" ? response.slice(0, 300) : null;
  const m = (response as { message?: unknown }).message;
  if (typeof m === "string") return m.slice(0, 300);
  if (Array.isArray(m)) return m.filter((x) => typeof x === "string").join("; ").slice(0, 300) || null;
  return null;
}

export function outcomeOf(status: string, httpStatus: number | null): OfflineSyncOutcome {
  if (status !== "DONE" || httpStatus == null) return "PROCESSING";
  return httpStatus >= 400 ? "REFUSED" : "ACCEPTED";
}

@Injectable()
export class OfflineSyncService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
  ) {}

  async report(
    p: Principal,
    q: { view: OfflineSyncView; userId?: string; page: number },
    now: Date = new Date(),
  ): Promise<OfflineSyncReportDto> {
    const since = new Date(now.getTime() - OFFLINE_SYNC_REPORT_DAYS * 24 * 60 * 60 * 1000);
    const stuckBefore = new Date(now.getTime() - OFFLINE_SYNC_STUCK_MINUTES * 60 * 1000);

    // ONE predicate for the page and its total, so they cannot disagree.
    const where: Prisma.OfflineSubmissionWhereInput = { createdAt: { gte: since } };
    if (q.userId) where.userId = q.userId;
    if (q.view === "refused") where.AND = [{ status: "DONE" }, { httpStatus: { gte: 400 } }];
    if (q.view === "processing") where.status = { not: "DONE" };

    return this.db.runAsTenant({ schoolId: p.schoolId, userId: p.userId }, async (tx) => {
      // The SUMMARY is the whole window, independent of the view and page.
      const [sumRow] = await tx.$queryRaw<
        Array<{ sent: bigint; accepted: bigint; refused: bigint; stuck: bigint; people: bigint }>
      >`
        SELECT count(*)                                                        AS sent,
               count(*) FILTER (WHERE status = 'DONE' AND "httpStatus" < 400)  AS accepted,
               count(*) FILTER (WHERE status = 'DONE' AND "httpStatus" >= 400) AS refused,
               count(*) FILTER (WHERE status <> 'DONE' AND "createdAt" < ${stuckBefore}) AS stuck,
               count(DISTINCT "userId")                                        AS people
          FROM offline_submission
         WHERE "createdAt" >= ${since}`;

      const [rows, total, people] = await Promise.all([
        tx.offlineSubmission.findMany({
          where,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          skip: (q.page - 1) * OFFLINE_SYNC_PAGE_SIZE,
          take: OFFLINE_SYNC_PAGE_SIZE,
          select: { id: true, userId: true, route: true, label: true, recordedAt: true, createdAt: true, status: true, httpStatus: true, response: true },
        }),
        tx.offlineSubmission.count({ where }),
        // Bounded by the school's STAFF, not its age; one extra proves a cut.
        tx.$queryRaw<Array<{ userId: string; lastSentAt: Date; sent: bigint; refused: bigint }>>`
          SELECT "userId", max("createdAt") AS "lastSentAt", count(*) AS sent,
                 count(*) FILTER (WHERE status = 'DONE' AND "httpStatus" >= 400) AS refused
            FROM offline_submission
           WHERE "createdAt" >= ${since}
           GROUP BY "userId"
           ORDER BY max("createdAt") DESC, "userId"
           LIMIT ${PEOPLE_CAP + 1}`,
      ]);

      const peopleRows = people.slice(0, PEOPLE_CAP);
      const ids = [...new Set([...rows.map((r) => r.userId), ...peopleRows.map((r) => r.userId)])];
      const names = new Map(
        (ids.length ? await tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }) : []).map((u) => [u.id, u.name]),
      );

      await this.audit.record(
        {
          actorId: p.userId,
          action: "offline_sync.report.read",
          entity: "school",
          entityId: p.schoolId,
          schoolId: p.schoolId,
          metadata: { view: q.view, userId: q.userId ?? null, page: q.page },
        },
        tx,
      );

      const s = sumRow ?? { sent: 0n, accepted: 0n, refused: 0n, stuck: 0n, people: 0n };
      return {
        summary: {
          sent: Number(s.sent),
          accepted: Number(s.accepted),
          refused: Number(s.refused),
          stuck: Number(s.stuck),
          people: Number(s.people),
          since,
        },
        view: q.view,
        userId: q.userId ?? null,
        rows: rows.map((r) => {
          const outcome = outcomeOf(r.status, r.httpStatus);
          return {
            id: r.id,
            userId: r.userId,
            userName: names.get(r.userId) ?? null,
            kind: kindOf(r.route),
            label: r.label,
            recordedAt: r.recordedAt,
            arrivedAt: r.createdAt,
            delayMinutes: r.recordedAt ? Math.max(0, Math.round((r.createdAt.getTime() - r.recordedAt.getTime()) / 60000)) : null,
            outcome,
            reason: outcome === "REFUSED" ? reasonOf(r.response) : null,
          };
        }),
        total,
        page: q.page,
        pageSize: OFFLINE_SYNC_PAGE_SIZE,
        people: peopleRows.map((r) => ({
          userId: r.userId,
          userName: names.get(r.userId) ?? null,
          lastSentAt: r.lastSentAt,
          sent: Number(r.sent),
          refused: Number(r.refused),
        })),
        peopleTruncated: people.length > PEOPLE_CAP,
      };
    });
  }
}
