// =============================================================================
// PUBLIC: check a statement of account against the school that issued it.
// =============================================================================
// The same shape as the receipt and report-card verifiers, deliberately — one
// way for a stranger (a sponsor, an embassy, a bank) to check a document this
// platform issued:
//
// NO CROSS-TENANT READ. The URL carries the school's slug, so the school is
// resolved from the RLS-exempt registry FIRST and the code is looked up under
// that school's GUC — an unauthenticated caller is confined by exactly the
// policy a member of staff is.
//
// ONE ANSWER FOR EVERY MISS: unknown school, unknown code and another school's
// code are the same 404, so a mistyped check cannot learn which half was right.
//
// It answers with the FIGURES THE STATEMENT PRINTED (opening, charged, paid,
// closing, per currency), so a doctored PDF is caught by comparison — not the
// account as it stands today, which may have moved since and would make a
// genuine older statement look forged.
// =============================================================================
import { Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import type { StatementVerificationDto } from "@sms/types";
import { AUDIT_LOG_SERVICE, TENANT_DATABASE, type AuditLogService, type TenantDatabase } from "../integrity/integrity.foundation";
import { SchoolRegionService } from "../foundation/school-region.service";
import { SYSTEM_ACTOR_ID } from "../billing/billing.constants";
import { VERIFICATION_CODE_LENGTH, normaliseVerificationCode } from "../common/verification-code";

const ZERO = "00000000-0000-0000-0000-000000000000";
const MISS = "No statement matches that code";

type Summary = Array<{ currency: string; openingMinor: number; debitsMinor: number; creditsMinor: number; closingMinor: number }>;

@Injectable()
export class StatementVerifyService {
  private readonly logger = new Logger(StatementVerifyService.name);

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly region: SchoolRegionService,
  ) {}

  async verify(slug: string, rawCode: string): Promise<StatementVerificationDto> {
    const code = normaliseVerificationCode(rawCode);
    if (code.length !== VERIFICATION_CODE_LENGTH) throw new NotFoundException(MISS);

    const school = await this.db.runAsTenant<{ id: string; name: string } | null>(
      { schoolId: ZERO, userId: ZERO },
      (tx) => tx.school.findFirst({ where: { slug, isPlatform: false }, select: { id: true, name: true } }),
    );
    if (!school) throw new NotFoundException(MISS);

    const found = await this.db.runAsTenant({ schoolId: school.id, userId: ZERO }, async (tx) => {
      const issue = await tx.statementIssue.findFirst({
        where: { code },
        select: { id: true, studentId: true, periodFrom: true, periodTo: true, issuedAt: true, summary: true },
      });
      if (!issue) return null;
      const student = await tx.user.findFirst({ where: { id: issue.studentId }, select: { name: true } });
      return { issue, studentName: student?.name ?? null };
    });
    if (!found || !found.studentName) throw new NotFoundException(MISS);

    // AUDITED: the answer names a pupil and what their family owed (Golden Rule
    // #5). The actor is the system — the caller is unauthenticated by design.
    await this.db
      .runAsTenant({ schoolId: school.id, userId: SYSTEM_ACTOR_ID }, (tx) =>
        this.audit.record(
          {
            actorId: SYSTEM_ACTOR_ID,
            action: "fee.statement.verify",
            entity: "user",
            entityId: found.issue.studentId,
            schoolId: school.id,
            metadata: { code },
          },
          tx,
        ),
      )
      .catch((e: unknown) => this.logger.warn(`statement verify not audited: ${String(e)}`));

    const region = await this.region.forSchool(school.id);
    const day = (d: Date) => new Date(d).toISOString().slice(0, 10);
    return {
      schoolName: school.name,
      schoolLocale: region.locale,
      schoolTimezone: region.timezone,
      studentName: found.studentName,
      from: day(found.issue.periodFrom),
      to: day(found.issue.periodTo),
      issuedAt: found.issue.issuedAt,
      currencies: found.issue.summary as unknown as Summary,
    };
  }
}
