// =============================================================================
// Approval attachments — removed six years after their request was decided
// =============================================================================
// A receipt, a quotation or a sick note was kept for as long as the platform
// existed. `WORKFLOW_ATTACHMENT_RETENTION_YEARS` (6) after a request is APPROVED
// or REJECTED this sweep removes the BYTES and stamps `bytesRemovedAt`; the row
// and its SHA-256 stay, so the decision record still names the document it was
// made on. Drafts, requests under review and revisions are never touched.
//
// A LEAVE sick note is stored ONCE, as a Vault document the approval attachment
// points at. Removing only the attachment would leave the note in the Vault for
// ever, which is the opposite of a retention rule — so when a Vault document
// holds the same object, that document row goes too and the leave request's
// link to it is cleared. (No foreign key references `document`.)
//
// PRIVILEGED and cross-tenant, oldest decision first, capped; BYTES FIRST, then
// the rows — a store that refuses is counted `failed` and retried next run;
// `backlog` is counted over the same predicate as the page.
// =============================================================================
import { Inject, Injectable, Logger } from "@nestjs/common";
import { Prisma } from "@sms/db";
import { WORKFLOW_ATTACHMENT_RETENTION_YEARS } from "@sms/types";
import { RETENTION_DATABASE } from "../integrity/integrity.constants";
import { RetentionDatabaseService } from "../integrity/retention/retention-database.service";
import { STORAGE_PROVIDER, type StorageProvider } from "./storage.provider";

import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
export const ATTACHMENT_RETENTION_BATCH = 500;

export type AttachmentRetentionResult = {
  /** Attachments whose bytes were removed. */
  removed: number;
  /** Of those, how many were a Vault document (a leave sick note) — removed too. */
  vaultCopiesRemoved: number;
  failed: number;
  backlog: number;
  skipped?: boolean;
};

const EMPTY: AttachmentRetentionResult = { removed: 0, vaultCopiesRemoved: 0, failed: 0, backlog: 0 };

@Injectable()
export class AttachmentRetentionService {
  private readonly logger = new Logger("AttachmentRetention");

  constructor(
    @Inject(RETENTION_DATABASE) private readonly db: RetentionDatabaseService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
  ) {}

  @RunsPrivileged({ timeoutMs: 600_000 })
  async sweep(trigger: "SCHEDULED" | "MANUAL" = "SCHEDULED", now = new Date()): Promise<AttachmentRetentionResult> {
    const client = this.db.client;
    if (!client) {
      this.logger.warn("Approval-attachment retention requested but no privileged DB — skipping. No expired files were removed.");
      return { ...EMPTY, skipped: true };
    }
    const cutoff = new Date(now);
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() - WORKFLOW_ATTACHMENT_RETENTION_YEARS);
    // Same arithmetic as `attachmentRetainUntil`, which every screen states.
    const due = Prisma.sql`
      FROM workflow_attachment wa
      JOIN workflow_request wr ON wr.id = wa."requestId" AND wr."schoolId" = wa."schoolId"
      WHERE wa."bytesRemovedAt" IS NULL
        AND wr.state IN ('APPROVED', 'REJECTED')
        AND wr."updatedAt" < ${cutoff}
    `;
    const rows = (await client.$queryRaw(Prisma.sql`
      SELECT wa.id, wa."fileKey", wa."schoolId" ${due}
      ORDER BY wr."updatedAt" ASC, wa.id ASC
      LIMIT ${ATTACHMENT_RETENTION_BATCH}
    `)) as Array<{ id: string; fileKey: string; schoolId: string }>;
    if (rows.length === 0) return EMPTY;
    const [{ total }] = (await client.$queryRaw(Prisma.sql`SELECT count(*)::int AS total ${due}`)) as Array<{ total: number }>;

    const result: AttachmentRetentionResult = { ...EMPTY, backlog: Math.max(0, total - rows.length) };
    for (const row of rows) {
      try {
        await this.storage.delete(row.fileKey);
      } catch (e) {
        result.failed++;
        this.logger.warn(`could not remove expired attachment ${row.fileKey}: ${(e as Error).message}`);
        continue;
      }
      await client.$transaction(async (tx) => {
        await tx.workflowAttachment.update({ where: { id: row.id }, data: { bytesRemovedAt: now } });
        const doc = await tx.document.findFirst({ where: { storageKey: row.fileKey, schoolId: row.schoolId }, select: { id: true } });
        if (doc) {
          await tx.leaveRequest.updateMany({ where: { attachmentDocId: doc.id }, data: { attachmentDocId: null } });
          await tx.document.delete({ where: { id: doc.id } });
          result.vaultCopiesRemoved++;
        }
      });
      result.removed++;
    }
    if (result.removed > 0 || result.failed > 0 || trigger === "MANUAL") {
      this.logger.log(
        `approval-attachment retention (${trigger}): ${result.removed} removed` +
          (result.vaultCopiesRemoved ? ` (${result.vaultCopiesRemoved} Vault copies)` : "") +
          (result.failed ? `, ${result.failed} left for the next run` : "") +
          (result.backlog ? `, ${result.backlog} still queued` : ""),
      );
    }
    return result;
  }
}
