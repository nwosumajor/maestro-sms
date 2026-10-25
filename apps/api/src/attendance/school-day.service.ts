// =============================================================================
// The school day — when pupils and staff are expected, and the grace
// =============================================================================
// ONE setting, three values, all "HH:MM" on the SCHOOL's own clock:
//   - pupilResumptionTime: a pupil seen arriving later (a gate scan) is LATE;
//   - staffResumptionTime: a clock-in later is LATE (it used to be the kiosk's
//     `lateAfter`; the migration carried each school's value across);
//   - lateGraceMinutes: how far past either still counts as on time.
// Read on the school's clock, so 07:45 in Lagos and 07:45 in Toronto each mean
// their own morning, and daylight saving comes from the tz database.
// The write is school-wide configuration — `rbac.manage` + step-up, like the
// reminder hour — and goes through the privileged client because `school` is
// SELECT-only for the app role; the audit row is written as the tenant.
// Changes apply from the NEXT arrival. A mark already made is never rewritten.
// =============================================================================
import { BadRequestException, Inject, Injectable, ServiceUnavailableException } from "@nestjs/common";
import {
  DEFAULT_STAFF_RESUMPTION,
  MAX_LATE_GRACE_MINUTES,
  effectiveGraceMinutes,
  hhmmMinutes,
  type SchoolDaySettingsDto,
} from "@sms/types";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import { AUDIT_LOG_SERVICE, TENANT_DATABASE, type AuditLogService, type Principal, type TenantDatabase } from "../integrity/integrity.foundation";
import { SchoolRegionService } from "../foundation/school-region.service";

import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
export type SchoolDayInput = { pupilResumptionTime?: string | null; staffResumptionTime?: string | null; lateGraceMinutes?: number | null };

@Injectable()
export class SchoolDayService {
  constructor(
    @Inject(PrivilegedDatabaseService) private readonly db: PrivilegedDatabaseService,
    @Inject(TENANT_DATABASE) private readonly tenant: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly region: SchoolRegionService,
  ) {}

  async get(p: Principal): Promise<SchoolDaySettingsDto> {
    const row = await this.tenant.runAsTenantReadOnly({ schoolId: p.schoolId, userId: p.userId }, (tx) =>
      tx.school.findFirst({ where: { id: p.schoolId }, select: { pupilResumptionTime: true, staffResumptionTime: true, lateGraceMinutes: true } }),
    );
    return this.dto(row ?? { pupilResumptionTime: null, staffResumptionTime: null, lateGraceMinutes: null }, (await this.region.forSchool(p.schoolId)).timezone);
  }

  @RunsPrivileged()
  async set(p: Principal, input: SchoolDayInput): Promise<SchoolDaySettingsDto> {
    const client = this.db.client;
    if (!client) throw new ServiceUnavailableException("Changing the school day requires the privileged database configuration");
    const data: SchoolDayInput = {};
    for (const k of ["pupilResumptionTime", "staffResumptionTime"] as const) {
      const v = input[k];
      if (v === undefined) continue;
      // Empty clears it — a school must be able to say "not set" as well as a time.
      if (v === null || v.trim() === "") data[k] = null;
      else if (hhmmMinutes(v) === null) throw new BadRequestException(`${k} must be a 24-hour time such as 07:45`);
      else data[k] = v.trim();
    }
    if (input.lateGraceMinutes !== undefined) {
      const g = input.lateGraceMinutes;
      if (g !== null && (!Number.isInteger(g) || g < 0 || g > MAX_LATE_GRACE_MINUTES)) {
        throw new BadRequestException(`lateGraceMinutes must be a whole number from 0 to ${MAX_LATE_GRACE_MINUTES}`);
      }
      data.lateGraceMinutes = g;
    }
    const row = await client.school.update({
      where: { id: p.schoolId },
      data,
      select: { pupilResumptionTime: true, staffResumptionTime: true, lateGraceMinutes: true },
    });
    await this.tenant.runAsTenant({ schoolId: p.schoolId, userId: p.userId }, (tx) =>
      this.audit.record(
        { actorId: p.userId, action: "attendance.school_day.set", entity: "school", entityId: p.schoolId, schoolId: p.schoolId, metadata: { ...data } },
        tx,
      ),
    );
    return this.dto(row, (await this.region.forSchool(p.schoolId)).timezone);
  }

  private dto(
    row: { pupilResumptionTime: string | null; staffResumptionTime: string | null; lateGraceMinutes: number | null },
    timezone: string,
  ): SchoolDaySettingsDto {
    return {
      pupilResumptionTime: row.pupilResumptionTime,
      staffResumptionTime: row.staffResumptionTime,
      lateGraceMinutes: row.lateGraceMinutes,
      effective: { staffResumptionTime: row.staffResumptionTime ?? DEFAULT_STAFF_RESUMPTION, graceMinutes: effectiveGraceMinutes(row.lateGraceMinutes) },
      timezone,
    };
  }
}
