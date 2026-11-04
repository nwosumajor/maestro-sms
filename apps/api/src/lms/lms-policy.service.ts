// =============================================================================
// The school's LMS policy — today, its default late-work rule.
// =============================================================================
// Stored on the `school` registry, where the app role is SELECT-only, so the
// WRITE goes through the privileged client on the worker exactly as the
// register-reminder hour and the money-policy card do; the read is an ordinary
// tenant read. Audited as the tenant.
// =============================================================================
import { BadRequestException, Inject, Injectable, Logger, ServiceUnavailableException } from "@nestjs/common";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantDatabase,
} from "../integrity/integrity.foundation";

export interface LmsLatePolicy {
  /** Percent off per day late; null = the school has no default rule. */
  percentPerDay: number | null;
  maxPercent: number | null;
}

@Injectable()
export class LmsPolicyService {
  private readonly logger = new Logger(LmsPolicyService.name);

  constructor(
    private readonly db: PrivilegedDatabaseService,
    @Inject(TENANT_DATABASE) private readonly tenant: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
  ) {}

  async getLatePolicy(p: Principal): Promise<LmsLatePolicy> {
    return this.tenant.runAsTenantReadOnly({ schoolId: p.schoolId, userId: p.userId }, async (tx) => {
      const row = (await tx.school.findFirst({
        where: { id: p.schoolId },
        select: { lmsLatePenaltyPercentPerDay: true, lmsLatePenaltyMaxPercent: true },
      })) as { lmsLatePenaltyPercentPerDay: number | null; lmsLatePenaltyMaxPercent: number | null } | null;
      return { percentPerDay: row?.lmsLatePenaltyPercentPerDay ?? null, maxPercent: row?.lmsLatePenaltyMaxPercent ?? null };
    });
  }

  /**
   * Set (or clear, with nulls) the school's default late rule. It applies to
   * work handed in AFTER the change: each submission keeps the penalty that
   * stood when it was handed in, so this can never move a mark already earned.
   */
  @RunsPrivileged()
  async setLatePolicy(p: Principal, input: LmsLatePolicy): Promise<LmsLatePolicy> {
    const ok = (v: number | null) => v === null || (Number.isInteger(v) && v >= 0 && v <= 100);
    if (!ok(input.percentPerDay) || !ok(input.maxPercent)) {
      throw new BadRequestException("Use whole percents from 0 to 100.");
    }
    const percentPerDay = input.percentPerDay && input.percentPerDay > 0 ? input.percentPerDay : null;
    const maxPercent = percentPerDay === null ? null : (input.maxPercent ?? 100);
    const client = this.db.client;
    if (!client) throw new ServiceUnavailableException("Changing the late-work rule requires the privileged database configuration");
    await client.school.update({
      where: { id: p.schoolId },
      data: { lmsLatePenaltyPercentPerDay: percentPerDay, lmsLatePenaltyMaxPercent: maxPercent },
    });
    await this.tenant.runAsTenant({ schoolId: p.schoolId, userId: p.userId }, (tx) =>
      this.audit.record(
        {
          actorId: p.userId,
          action: "lms.late_policy.set",
          entity: "school",
          entityId: p.schoolId,
          schoolId: p.schoolId,
          metadata: { percentPerDay, maxPercent },
        },
        tx,
      ),
    );
    this.logger.log(`LMS late rule for ${p.schoolId}: ${percentPerDay ?? "none"}%/day, max ${maxPercent ?? "-"}%`);
    return { percentPerDay, maxPercent };
  }
}
