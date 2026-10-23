import type { TenantTx } from "../integrity/integrity.foundation";

/**
 * ABANDONED UPLOADS — the bookkeeping half.
 *
 * A presigned PUT goes browser → bucket, so the bytes can arrive with nothing
 * ever recording them: the tab is closed, the connection drops, or confirm
 * refuses the file. Those objects are unreachable by any screen and still hold
 * whatever was in them — a sick note, a photo on a child's case. The storage
 * provider cannot LIST, so "objects nobody references" is not a question the
 * bucket can answer; instead every minted upload link is written down here and
 * crossed off on confirm, and `AbandonedUploadService` deletes what is still
 * written down a day later.
 *
 * Both calls run in the CALLER's tenant transaction, so the record and the
 * link (or the record and the confirmed file) cannot disagree.
 */
export type PendingUploadPurpose = "WORKFLOW_ATTACHMENT" | "DISCIPLINE_EVIDENCE" | "LMS_CONTENT_FILE" | "PAYMENT_EVIDENCE";

export async function recordPendingUpload(
  tx: TenantTx,
  input: { schoolId: string; fileKey: string; purpose: PendingUploadPurpose; createdById: string },
): Promise<void> {
  await tx.pendingUpload.create({ data: input });
}

/** Cross the upload off — in the same transaction that records the file. A key
 *  with no pending row (a Vault document attached to a leave request) is a
 *  no-op, not an error. */
export async function clearPendingUpload(tx: TenantTx, fileKey: string): Promise<void> {
  await tx.pendingUpload.deleteMany({ where: { fileKey } });
}
