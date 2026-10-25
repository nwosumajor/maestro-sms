// =============================================================================
// Applicants' CVs — removed six months after the candidate was turned down
// =============================================================================
// Nothing ever removed a CV: every candidate a school did not hire left their
// CV in the bucket for as long as the platform existed. `CV_RETENTION_MONTHS`
// after a candidate was turned down — REJECTED, or the vacancy CLOSED or FILLED
// without them, whichever came first (`turnedDownAt` in @sms/types, which every
// screen states) — this sweep removes the FILE, clears `cvKey` and stamps
// `cvRemovedAt`. The applicant row stays, so the recruitment record still reads.
//
// NEVER a hired candidate's: HIRED or converted applicants are excluded, and
// conversion files the CV into the new employee's documents — a CV whose object
// a Vault document holds is skipped too, so the employment record cannot lose
// it by any route.
//
// PRIVILEGED and cross-tenant, oldest first, capped; BYTES FIRST, then the row —
// a store that refuses is counted `failed` and retried next run. Taking a CV
// removes it from the predicate (cvRemovedAt), so the cap always advances.
// Each removal is audited to the SYSTEM actor in its school.
// =============================================================================
import { Inject, Injectable, Logger } from "@nestjs/common";
import { Prisma } from "@sms/db";
import { CV_RETENTION_MONTHS } from "@sms/types";
import { SYSTEM_ACTOR_ID } from "../billing/billing.constants";
import { RETENTION_DATABASE } from "../integrity/integrity.constants";
import { RetentionDatabaseService } from "../integrity/retention/retention-database.service";
import { STORAGE_PROVIDER, type StorageProvider } from "./storage.provider";

import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
export const CV_RETENTION_BATCH = 500;

export type CvRetentionResult = { removed: number; failed: number; backlog: number; skipped?: boolean };

const EMPTY: CvRetentionResult = { removed: 0, failed: 0, backlog: 0 };

@Injectable()
export class CvRetentionService {
  private readonly logger = new Logger("CvRetention");

  constructor(
    @Inject(RETENTION_DATABASE) private readonly db: RetentionDatabaseService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
  ) {}

  @RunsPrivileged({ timeoutMs: 600_000 })
  async sweep(trigger: "SCHEDULED" | "MANUAL" = "SCHEDULED", now = new Date()): Promise<CvRetentionResult> {
    const client = this.db.client;
    if (!client) {
      this.logger.warn("CV retention requested but no privileged DB — skipping. No expired CVs were removed.");
      return { ...EMPTY, skipped: true };
    }
    // `turnedDownAt`, in SQL: LEAST ignores NULLs, so it is whichever of the
    // rejection and the vacancy's close came first. Months added the way
    // `addMonthsClamped` does, so the date the screen states is the date kept.
    const turnedDown = Prisma.sql`LEAST(CASE WHEN a.stage = 'REJECTED' THEN a."decidedAt" END, r."closedAt")`;
    const due = Prisma.sql`
      FROM applicant a
      JOIN job_requisition r ON r.id = a."requisitionId" AND r."schoolId" = a."schoolId"
      WHERE a."cvKey" IS NOT NULL
        AND a."cvRemovedAt" IS NULL
        AND a.stage <> 'HIRED'
        AND a."convertedUserId" IS NULL
        AND ${turnedDown} + make_interval(months => ${CV_RETENTION_MONTHS}::int) <= ${now}
        AND NOT EXISTS (SELECT 1 FROM document d WHERE d."storageKey" = a."cvKey")
    `;
    const rows = (await client.$queryRaw(Prisma.sql`
      SELECT a.id, a."cvKey", a."schoolId" ${due}
      ORDER BY ${turnedDown} ASC, a.id ASC
      LIMIT ${CV_RETENTION_BATCH}
    `)) as Array<{ id: string; cvKey: string; schoolId: string }>;
    if (rows.length === 0) return EMPTY;
    const [{ total }] = (await client.$queryRaw(Prisma.sql`SELECT count(*)::int AS total ${due}`)) as Array<{ total: number }>;

    const result: CvRetentionResult = { ...EMPTY, backlog: Math.max(0, total - rows.length) };
    for (const row of rows) {
      try {
        await this.storage.delete(row.cvKey);
        await client.$transaction(async (tx) => {
          await tx.applicant.update({ where: { id: row.id }, data: { cvKey: null, cvRemovedAt: now } });
          await tx.auditLog.create({
            data: {
              schoolId: row.schoolId,
              actorId: SYSTEM_ACTOR_ID,
              action: "hr.recruit.cv.retention_removed",
              entity: "applicant",
              entityId: row.id,
              metadata: { trigger, retentionMonths: CV_RETENTION_MONTHS },
            },
          });
        });
        result.removed++;
      } catch (e) {
        result.failed++;
        this.logger.warn(`school ${row.schoolId}: could not remove expired CV for applicant ${row.id}: ${(e as Error).message}`);
      }
    }
    if (result.removed > 0 || result.failed > 0 || trigger === "MANUAL") {
      this.logger.log(
        `CV retention (${trigger}): ${result.removed} removed` +
          (result.failed ? `, ${result.failed} left for the next run` : "") +
          (result.backlog ? `, ${result.backlog} still queued` : ""),
      );
    }
    return result;
  }
}
