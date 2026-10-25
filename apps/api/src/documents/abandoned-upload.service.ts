// =============================================================================
// Abandoned uploads — removing bytes that nothing records
// =============================================================================
// Every presigned upload link for an approval attachment or a piece of
// discipline evidence is written to `pending_upload` when it is minted and
// crossed off in the transaction that confirms the file (`pending-upload.ts`).
// A row still here after ABANDONED_UPLOAD_HOURS is an upload nobody finished:
// the tab was closed, the connection dropped, or confirm refused the file. Its
// bytes sit in the bucket where no screen can reach them, still holding a sick
// note or a photo from a child's case.
//
// PRIVILEGED and cross-tenant, like the retention sweeps: one pass over the
// fleet, oldest first. BYTES FIRST, THEN THE ROW — the row is the only record of
// where the object lives, so it goes only once the delete succeeded; a store
// that refuses is counted in `failed` and retried next run.
//
// A key that a CONFIRMED record does point at is never deleted, whatever the
// pending table says. That cannot happen through the code (confirm clears the
// row in the same transaction), and that is exactly why it is checked: this is
// the one sweep that deletes a user's file, and being wrong is not recoverable.
// =============================================================================
import { Inject, Injectable, Logger } from "@nestjs/common";
import { Prisma } from "@sms/db";
import { RETENTION_DATABASE } from "../integrity/integrity.constants";
import { RetentionDatabaseService } from "../integrity/retention/retention-database.service";
import { STORAGE_PROVIDER, type StorageProvider } from "./storage.provider";

import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
/** How old an unconfirmed upload must be before it counts as abandoned. A day,
 *  so an upload in progress over a slow connection is never taken. */
export const ABANDONED_UPLOAD_HOURS = 24;
/** Uploads cleared per run. */
export const ABANDONED_UPLOAD_BATCH = 500;

export type AbandonedUploadResult = {
  /** Abandoned objects whose bytes were deleted. */
  removed: number;
  /** Pending rows whose key a confirmed record DOES name — row cleared, bytes kept. */
  keptReferenced: number;
  /** Objects the store would not delete; left for the next run. */
  failed: number;
  /** Abandoned uploads still waiting beyond this run's cap. */
  backlog: number;
  skipped?: boolean;
};

const EMPTY: AbandonedUploadResult = { removed: 0, keptReferenced: 0, failed: 0, backlog: 0 };

@Injectable()
export class AbandonedUploadService {
  private readonly logger = new Logger("AbandonedUploads");

  constructor(
    @Inject(RETENTION_DATABASE) private readonly db: RetentionDatabaseService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
  ) {}

  @RunsPrivileged({ timeoutMs: 600_000 })
  async sweep(trigger: "SCHEDULED" | "MANUAL" = "SCHEDULED"): Promise<AbandonedUploadResult> {
    const client = this.db.client;
    if (!client) {
      // SAY SO — a sweep that returns zeros in silence reads as a quiet night.
      this.logger.warn("Abandoned-upload sweep requested but no privileged DB — skipping. No abandoned files were removed.");
      return { ...EMPTY, skipped: true };
    }
    const cutoff = new Date(Date.now() - ABANDONED_UPLOAD_HOURS * 3_600_000);
    // Named once, so the PAGE and the BACKLOG count the same set. Every row
    // taken leaves the predicate (it is deleted), so the cap advances.
    const due = Prisma.sql`FROM pending_upload pu WHERE pu."createdAt" < ${cutoff}`;
    const rows = (await client.$queryRaw(Prisma.sql`
      SELECT pu.id, pu."fileKey" ${due}
      ORDER BY pu."createdAt" ASC, pu.id ASC
      LIMIT ${ABANDONED_UPLOAD_BATCH}
    `)) as Array<{ id: string; fileKey: string }>;
    if (rows.length === 0) return EMPTY;
    const [{ total }] = (await client.$queryRaw(Prisma.sql`SELECT count(*)::int AS total ${due}`)) as Array<{ total: number }>;

    // Which of these keys a confirmed record names — asked once for the batch.
    const keys = rows.map((r) => r.fileKey);
    const referenced = new Set(
      (
        (await client.$queryRaw(Prisma.sql`
          SELECT "fileKey" AS key FROM workflow_attachment WHERE "fileKey" = ANY(${keys})
          UNION
          SELECT "fileKey" AS key FROM discipline_evidence WHERE "fileKey" = ANY(${keys})
          UNION
          SELECT "fileKey" AS key FROM lms_content WHERE "fileKey" = ANY(${keys}) AND "fileUploaded"
        `)) as Array<{ key: string }>
      ).map((r) => r.key),
    );

    const result: AbandonedUploadResult = { ...EMPTY, backlog: Math.max(0, total - rows.length) };
    for (const row of rows) {
      if (!referenced.has(row.fileKey)) {
        try {
          await this.storage.delete(row.fileKey);
        } catch (e) {
          result.failed++;
          this.logger.warn(`could not remove abandoned upload ${row.fileKey}: ${(e as Error).message}`);
          continue;
        }
        result.removed++;
      } else {
        result.keptReferenced++;
      }
      await client.pendingUpload.delete({ where: { id: row.id } });
    }
    if (result.removed > 0 || result.failed > 0 || trigger === "MANUAL") {
      this.logger.log(
        `abandoned uploads (${trigger}): ${result.removed} removed` +
          (result.keptReferenced ? `, ${result.keptReferenced} still referenced (kept)` : "") +
          (result.failed ? `, ${result.failed} left for the next run` : "") +
          (result.backlog ? `, ${result.backlog} still queued` : ""),
      );
    }
    return result;
  }
}
