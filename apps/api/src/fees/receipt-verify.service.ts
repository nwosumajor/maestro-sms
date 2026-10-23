// =============================================================================
// PUBLIC: check a receipt against the school that issued it (finance stage 6a)
// =============================================================================
// The same shape as the report-card verifier, deliberately — one way for a
// stranger to check a document this platform issued:
//
// NO CROSS-TENANT READ. The URL carries the school's slug, so the school is
// resolved from the RLS-exempt registry FIRST and the code is looked up under
// that school's GUC. An unauthenticated caller is confined by exactly the policy
// a member of staff is; a privileged client on an internet-facing route would
// have given a public endpoint more reach than the app role has.
//
// ONE ANSWER FOR EVERY MISS: unknown school, unknown code and a code belonging
// to another school are the same 404, so a mistyped check cannot learn which
// half it got right.
//
// A DISABLED SCHOOL'S RECEIPTS STILL VERIFY. Verification asks the school for
// nothing; it reports a payment that happened. Withholding it would penalise
// the family for the school's billing.
// =============================================================================
import { Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import type { ReceiptVerificationDto } from "@sms/types";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type TenantDatabase,
} from "../integrity/integrity.foundation";
import { SchoolRegionService } from "../foundation/school-region.service";
import { SYSTEM_ACTOR_ID } from "../billing/billing.constants";
import { VERIFICATION_CODE_LENGTH, normaliseVerificationCode } from "../common/verification-code";

/** The all-zero uuid: a principal where there is no acting user. */
const ZERO = "00000000-0000-0000-0000-000000000000";
const MISS = "No receipt matches that code";

@Injectable()
export class ReceiptVerifyService {
  private readonly logger = new Logger(ReceiptVerifyService.name);

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly region: SchoolRegionService,
  ) {}

  async verify(slug: string, rawCode: string): Promise<ReceiptVerificationDto> {
    const code = normaliseVerificationCode(rawCode);
    if (code.length !== VERIFICATION_CODE_LENGTH) throw new NotFoundException(MISS);

    const school = await this.db.runAsTenant<{ id: string; name: string } | null>(
      { schoolId: ZERO, userId: ZERO },
      (tx) => tx.school.findFirst({ where: { slug, isPlatform: false }, select: { id: true, name: true } }),
    );
    if (!school) throw new NotFoundException(MISS);

    const found = await this.db.runAsTenant({ schoolId: school.id, userId: ZERO }, async (tx) => {
      const r = await tx.receipt.findFirst({
        where: { verificationCode: code },
        select: {
          number: true, status: true, issuedAt: true, voidedAt: true,
          payment: {
            select: {
              id: true, paidAt: true, amountMinor: true, method: true,
              invoice: { select: { reference: true, currency: true, studentId: true } },
            },
          },
        },
      });
      if (!r) return null;
      const student = await tx.user.findFirst({ where: { id: r.payment.invoice.studentId }, select: { name: true } });
      return { r, studentName: student?.name ?? null };
    });
    if (!found || !found.studentName) throw new NotFoundException(MISS);

    // AUDITED: the answer names a pupil and an amount paid for them (Golden
    // Rule #5). The actor is the system — the caller is unauthenticated by
    // design, and inventing an identity would make the trail say something
    // untrue. What an investigation into a leaked code needs is that this code
    // was resolved, and when.
    // IN a transaction: `record` without one logs and DROPS the row — which is
    // what this did, under a comment saying it was audited.
    await this.db
      .runAsTenant({ schoolId: school.id, userId: SYSTEM_ACTOR_ID }, (tx) =>
        this.audit.record(
          {
            actorId: SYSTEM_ACTOR_ID,
            action: "fee.receipt.verify",
            entity: "payment",
            entityId: found.r.payment.id,
            schoolId: school.id,
            metadata: { receipt: found.r.number },
          },
          tx,
        ),
      )
      .catch((e: unknown) => this.logger.warn(`receipt verify not audited: ${String(e)}`));

    const region = await this.region.forSchool(school.id);
    return {
      schoolName: school.name,
      schoolLocale: region.locale,
      schoolTimezone: region.timezone,
      receiptNumber: found.r.number,
      status: found.r.status === "VOID" ? "VOID" : "ISSUED",
      issuedAt: found.r.issuedAt,
      voidedAt: found.r.voidedAt,
      paidAt: found.r.payment.paidAt,
      amountMinor: found.r.payment.amountMinor,
      currency: found.r.payment.invoice.currency,
      method: found.r.payment.method,
      invoiceReference: found.r.payment.invoice.reference,
      studentName: found.studentName,
    };
  }
}
