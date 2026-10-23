// =============================================================================
// Proof of payment (finance stage 6c)
// =============================================================================
// A teller slip or a transfer screenshot, attached to a payment so the second
// signature can look at it before posting. The same three steps as every other
// upload here (presign -> PUT -> confirm), through the same shared checks: the
// claim is refused before an upload, and on confirm the server READS the bytes
// — arrived, within size, a PDF / JPEG / PNG by content — before anything is
// recorded. Abandoned uploads are crossed off by the pending-upload sweep.
//
// WHO: anyone in the finance read scope may OPEN it (an approver must see what
// the decision turns on). ADDING it is the finance office (`fee.manage`) or the
// cashier who KEYED that payment — not every record-only holder on every
// payment. 404-not-403 throughout: a payment names a pupil and an amount.
// =============================================================================
import { BadRequestException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { FEES_PERMISSIONS, inFinanceReadScope, type PaymentEvidenceDto } from "@sms/types";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
  type TenantTx,
} from "../integrity/integrity.foundation";
import { STORAGE_PROVIDER, type StorageProvider } from "../documents/storage.provider";
import { assertClaimedUpload, safeFileSegment, verifyAndSealUpload } from "../documents/verify-upload";
import { clearPendingUpload, recordPendingUpload } from "../documents/pending-upload";

/** The evidence on one payment, oldest first, with who added each. */
export async function evidenceOf(tx: TenantTx, paymentId: string): Promise<PaymentEvidenceDto[]> {
  const rows = await tx.paymentEvidence.findMany({
    where: { paymentId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, fileName: true, contentType: true, sizeBytes: true, uploadedById: true, createdAt: true },
  });
  const ids = [...new Set(rows.map((r) => r.uploadedById))];
  const names = new Map((ids.length ? await tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }) : []).map((u) => [u.id, u.name]));
  return rows.map(({ uploadedById, ...r }) => ({ ...r, uploadedByName: names.get(uploadedById) ?? null }));
}

/** May this person ADD proof to this payment? The office, or whoever keyed it. */
export function mayAddEvidence(p: Principal, pay: { recordedById: string; manual: boolean }): boolean {
  if (!inFinanceReadScope(p.roles)) return false;
  if (p.permissions.includes(FEES_PERMISSIONS.FEE_MANAGE)) return true;
  return p.permissions.includes(FEES_PERMISSIONS.FEE_PAYMENT_RECORD) && pay.manual && pay.recordedById === p.userId;
}

@Injectable()
export class PaymentEvidenceService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  private async payableFor(tx: TenantTx, p: Principal, paymentId: string) {
    const pay = await tx.payment.findFirst({ where: { id: paymentId }, select: { id: true, recordedById: true, manual: true } });
    if (!pay || !mayAddEvidence(p, pay)) throw new NotFoundException("Payment not found");
    return pay;
  }

  async presign(p: Principal, paymentId: string, input: { fileName: string; contentType: string; sizeBytes: number }): Promise<{ url: string; key: string }> {
    // The claim, refused before an upload rather than after one.
    assertClaimedUpload(input);
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      await this.payableFor(tx, p, paymentId);
      const key = `payments/${p.schoolId}/${paymentId}/${Date.now()}_${safeFileSegment(input.fileName)}`;
      await recordPendingUpload(tx, { schoolId: p.schoolId, fileKey: key, purpose: "PAYMENT_EVIDENCE", createdById: p.userId });
      const { url } = await this.storage.presignUpload({ key, contentType: input.contentType, sizeBytes: input.sizeBytes });
      return { url, key };
    });
  }

  /** Record it ONLY once the bytes have been read. A refusal records nothing. */
  async confirm(p: Principal, paymentId: string, input: { key: string; fileName: string }): Promise<PaymentEvidenceDto[]> {
    const prefix = `payments/${p.schoolId}/${paymentId}/`;
    if (!input.key.startsWith(prefix) || input.key.includes("..")) throw new BadRequestException("key does not match this payment");
    await this.db.runAsTenantReadOnly(this.ctx(p), (tx) => this.payableFor(tx, p, paymentId));
    // Read OUTSIDE a transaction: up to 10 MB from storage must not hold a
    // pooled connection.
    const verified = await verifyAndSealUpload(this.storage, input.key);
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      await this.payableFor(tx, p, paymentId);
      const ev = await tx.paymentEvidence.create({
        data: {
          schoolId: p.schoolId,
          paymentId,
          fileKey: verified.key,
          fileName: input.fileName.slice(0, 200),
          contentType: verified.contentType,
          sizeBytes: verified.sizeBytes,
          sha256: verified.sha256,
          uploadedById: p.userId,
        },
        select: { id: true },
      });
      await clearPendingUpload(tx, input.key);
      await this.audit.record(
        {
          actorId: p.userId,
          action: "fee.payment.evidence",
          entity: "payment",
          entityId: paymentId,
          schoolId: p.schoolId,
          metadata: { evidenceId: ev.id, fileName: input.fileName, contentType: verified.contentType, sizeBytes: verified.sizeBytes, sha256: verified.sha256 },
        },
        tx,
      );
      return evidenceOf(tx, paymentId);
    });
  }

  /** Open one piece — the finance read scope; audited, as every financial file that leaves is. */
  async open(p: Principal, paymentId: string, evidenceId: string): Promise<{ url: string }> {
    if (!inFinanceReadScope(p.roles)) throw new NotFoundException("Evidence not found");
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const ev = await tx.paymentEvidence.findFirst({ where: { id: evidenceId, paymentId }, select: { fileKey: true, fileName: true } });
      if (!ev) throw new NotFoundException("Evidence not found");
      await this.audit.record(
        { actorId: p.userId, action: "fee.payment.evidence.read", entity: "payment", entityId: paymentId, schoolId: p.schoolId, metadata: { evidenceId } },
        tx,
      );
      const { url } = await this.storage.presignDownload({ key: ev.fileKey, filename: ev.fileName });
      return { url };
    });
  }
}
