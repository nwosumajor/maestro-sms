// =============================================================================
// OperatorUserService — super_admin cross-tenant user directory + governance
// =============================================================================
// The platform owner must be able to SEE and GOVERN the people inside any school:
// list users, suspend/reactivate accounts, clear a lockout, reset a password,
// reset (disable) a user's 2FA, and MANDATE 2FA for a user or a whole role.
//
// Listing/mutating users across ARBITRARY tenants crosses the RLS boundary, which
// the least-privilege app role cannot do — so, exactly like OperatorProvisioning
// and the retention/dunning jobs, this connects through a PRIVILEGED client
// (DATABASE_MIGRATE_URL, else DATABASE_RETENTION_URL) that bypasses RLS by design.
// It is reachable ONLY from the platform.operate + step-up-gated operator routes,
// and every mutation is audit-logged in the OPERATOR's own tenant.
//
// Least-privilege default: with no privileged URL the client is null and the whole
// surface is DISABLED (503) rather than silently escalating.
//
// SECURITY: a super_admin user can NEVER be targeted by these operations (no
// cross-operator tamper, no self-suspend) — they are the platform's root tier.
// =============================================================================

import { lockStatus } from "../auth/lockout";
import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import type { PrismaClient } from "@sms/db";
import type { OperatorUserDto } from "@sms/types";
import { OPERATOR_PERMISSIONS } from "@sms/types";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantDatabase,
} from "../integrity/integrity.foundation";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";

import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
const SUPER_ADMIN = "super_admin";

@Injectable()
export class OperatorUserService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly privileged: PrivilegedDatabaseService,
  ) {}

  private client(): PrismaClient {
    const c = this.privileged.client;
    if (!c) throw new ServiceUnavailableException("Operator user management is not configured");
    return c;
  }

  private genPassword(): string {
    return crypto.randomBytes(9).toString("base64url");
  }

  /** Load a user (by id) and assert it exists, belongs to schoolId, and is not a super_admin. */
  private async loadGovernable(
    schoolId: string,
    userId: string,
  ): Promise<{ id: string; roles: string[] }> {
    const db = this.client();
    const user = await db.user.findFirst({
      // Not an account in the PLATFORM org — the school tools never govern
      // platform staff (F40). Same 404 as an unknown user.
      where: { id: userId, schoolId, school: { isPlatform: false } },
      select: { id: true, roles: { select: { role: { select: { name: true } } } } },
    });
    if (!user) throw new NotFoundException("User not found");
    const roles = user.roles.map((r) => r.role.name);
    if (roles.includes(SUPER_ADMIN)) {
      // 404 not 403 — never reveal that the target is a protected operator account.
      throw new NotFoundException("User not found");
    }
    return { id: user.id, roles };
  }

  // --- reads -----------------------------------------------------------------
  /**
   * Every account in a school, cross-tenant.
   *
   * GOLDEN RULE #5 — this read is AUDITED, and was not. It returns names and
   * email addresses for the whole school: measured on the demo tenant, 980 rows
   * of which 901 are pupils. Its sibling `listSchoolStudents` returns strictly
   * LESS about the same children and has always logged `operator.students.view`;
   * this one took no principal at all (the controller passed `_p`), so a
   * platform operator could read every pupil's name and email in any school and
   * leave no trace. The audit helper was already here — the read just never
   * called it.
   */
  @RunsPrivileged()
  async listUsers(p: Principal, schoolId: string): Promise<OperatorUserDto[]> {
    const db = this.client();
    // Never the platform org's own staff list through a school support tool.
    const school = await db.school.findFirst({ where: { id: schoolId, isPlatform: false }, select: { id: true } });
    if (!school) throw new NotFoundException("School not found");
    // PUPILS AND GUARDIANS ONLY WITH platform.student.read (finding F40). This
    // route is gated on platform.user.read — support triage, LENDABLE to a
    // manager — while its sibling listing strictly LESS about the same
    // children is owner-only. So a lent permission read every pupil's name,
    // email and unique id. Support triage is about staff accounts.
    const familyHidden = !p.permissions.includes(OPERATOR_PERMISSIONS.PLATFORM_STUDENT_READ);
    const users = await db.user.findMany({
      where: {
        schoolId,
        ...(familyHidden ? { NOT: { roles: { some: { role: { name: { in: ["student", "parent"] } } } } } } : {}),
      },
      orderBy: { name: "asc" },
      select: {
        id: true,
        uniqueId: true,
        name: true,
        email: true,
        status: true,
        mfaEnabled: true,
        mfaRequired: true,
        locked: true,
        lockedUntil: true,
        failedLoginCount: true,
        roles: { select: { role: { select: { name: true } } } },
      },
    });
    // Log the VIEW, with the target school and how many people were listed —
    // never the names themselves, which would copy the PII into the audit log.
    // Matches operator.students.view exactly.
    await this.auditInOperatorTenant(p, "operator.users.view", schoolId, {
      targetSchoolId: schoolId,
      count: users.length,
      pupilsAndGuardiansIncluded: !familyHidden,
    });
    return users.map((u) => {
      const roles = u.roles.map((r) => r.role.name);
      // What the lock IS, by the one policy — the raw flag stays set on an
      // expired temporary lock until the next sign-in attempt.
      const lock = lockStatus(u, roles.includes("super_admin"));
      return {
        id: u.id,
        uniqueId: u.uniqueId,
        name: u.name,
        email: u.email,
        roles,
        status: u.status,
        mfaEnabled: u.mfaEnabled,
        mfaRequired: u.mfaRequired,
        locked: lock.locked,
        lockedUntil: u.lockedUntil,
        lockReleasesAt: lock.releasesAt,
        lockPermanent: lock.permanent,
      };
    });
  }

  // --- mutations (all audited in the operator's own tenant) ------------------
  @RunsPrivileged()
  async setStatus(p: Principal, schoolId: string, userId: string, status: "ACTIVE" | "DISABLED") {
    await this.loadGovernable(schoolId, userId);
    await this.client().user.update({ where: { id: userId }, data: { status } });
    await this.auditInOperatorTenant(p, "operator.user.status", userId, { targetSchoolId: schoolId, status });
    return { id: userId, status };
  }

  @RunsPrivileged()
  async unlock(p: Principal, schoolId: string, userId: string) {
    await this.loadGovernable(schoolId, userId);
    await this.client().user.update({
      where: { id: userId },
      data: { failedLoginCount: 0, locked: false, lockedUntil: null },
    });
    await this.auditInOperatorTenant(p, "operator.user.unlock", userId, { targetSchoolId: schoolId });
    return { id: userId, unlocked: true };
  }

  /** Issue a fresh one-time password (forces a re-login). Returns it ONCE. */
  @RunsPrivileged()
  async resetPassword(p: Principal, schoolId: string, userId: string) {
    await this.loadGovernable(schoolId, userId);
    const tempPassword = this.genPassword();
    const passwordHash = await bcrypt.hash(tempPassword, 10);
    await this.client().user.update({
      where: { id: userId },
      // Temp password: null passwordChangedAt forces a change on first login. Also
      // clears any lockout so the user can actually use the temp credential, and
      // stamps tempPasswordSetAt so an UNUSED reset goes stale in 7 days rather
      // than leaving a working password for an account someone was worried enough
      // about to reset.
      data: {
        passwordHash,
        failedLoginCount: 0,
        locked: false,
        lockedUntil: null,
        passwordChangedAt: null,
        tempPasswordSetAt: new Date(),
      },
    });
    await this.auditInOperatorTenant(p, "operator.user.password_reset", userId, {
      targetSchoolId: schoolId,
    });
    return { id: userId, tempPassword };
  }

  /** Clear a user's TOTP enrolment (e.g. lost authenticator). They re-enrol next login. */
  @RunsPrivileged()
  async resetMfa(p: Principal, schoolId: string, userId: string) {
    await this.loadGovernable(schoolId, userId);
    await this.client().user.update({
      where: { id: userId },
      data: { mfaSecret: null, mfaEnabled: false },
    });
    await this.auditInOperatorTenant(p, "operator.user.mfa_reset", userId, { targetSchoolId: schoolId });
    return { id: userId, mfaEnabled: false };
  }

  /** Mandate (or release) MFA for a single user. */
  @RunsPrivileged()
  async setMfaRequired(p: Principal, schoolId: string, userId: string, required: boolean) {
    await this.loadGovernable(schoolId, userId);
    await this.client().user.update({ where: { id: userId }, data: { mfaRequired: required } });
    await this.auditInOperatorTenant(p, "operator.user.mfa_required", userId, {
      targetSchoolId: schoolId,
      required,
    });
    return { id: userId, mfaRequired: required };
  }

  /** Mandate (or release) MFA for every (non-super_admin) user holding a role. */
  @RunsPrivileged()
  async setRoleMfaRequired(p: Principal, schoolId: string, roleName: string, required: boolean) {
    if (roleName === SUPER_ADMIN) throw new ConflictException("Cannot govern the super_admin role");
    const db = this.client();
    const role = await db.role.findFirst({ where: { name: roleName }, select: { id: true } });
    if (!role) throw new NotFoundException("Role not found");
    const result = await db.user.updateMany({
      where: { schoolId, roles: { some: { roleId: role.id } } },
      data: { mfaRequired: required },
    });
    await this.auditInOperatorTenant(p, "operator.role.mfa_required", roleName, {
      targetSchoolId: schoolId,
      roleName,
      required,
      affected: result.count,
    });
    return { roleName, required, affected: result.count };
  }

  /** Audit lands in the OPERATOR's own tenant (the actor FK is the operator). */
  private async auditInOperatorTenant(
    p: Principal,
    action: string,
    entityId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await this.db.runAsTenant({ schoolId: p.schoolId, userId: p.userId }, (tx) =>
      this.audit.record(
        { actorId: p.userId, action, entity: "user", entityId, schoolId: p.schoolId, metadata },
        tx,
      ),
    );
  }
}
