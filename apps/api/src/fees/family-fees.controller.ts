// =============================================================================
// A family's fees at a glance — route (finance stage 8a)
// =============================================================================
// `GET /fees/family-summary`: per child the caller is the guardian of (or, for
// a pupil, themself), per currency — owed, late, awaiting approval, paid
// lately, credit held, and the next bill due. Relationship-scoped in the
// service; anybody with no children here gets an empty list, never another
// family's figures.
// =============================================================================

import { Controller, Get, Inject } from "@nestjs/common";
import { FEES_PERMISSIONS, MODULES, type PupilFeeSummaryDto } from "@sms/types";
import { RequireModule } from "../auth/require-module.decorator";
import { RequirePermission } from "../auth/require-permission.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import { TENANT_DATABASE, type Principal, type TenantDatabase } from "../integrity/integrity.foundation";
import { PUPIL_FEE_PAID_WINDOW_DAYS, pupilFeeSummaries } from "./pupil-fee-summary";

@RequireModule(MODULES.FEES)
@Controller("fees")
export class FamilyFeesController {
  constructor(@Inject(TENANT_DATABASE) private readonly db: TenantDatabase) {}

  @Get("family-summary")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  summary(@CurrentPrincipal() p: Principal): Promise<PupilFeeSummaryDto[]> {
    return this.db.runAsTenantReadOnly({ schoolId: p.schoolId, userId: p.userId }, async (tx) => {
      // WHO: the caller's own children, and the caller if they are a pupil —
      // from the guardian links and the caller's own id, never from a request.
      const links = await tx.parentChild.findMany({ where: { parentId: p.userId }, select: { studentId: true } });
      const ids = [...new Set([...links.map((l) => l.studentId), ...(p.roles.includes("student") ? [p.userId] : [])])];
      if (ids.length === 0) return [];
      const [people, sums] = await Promise.all([
        tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }),
        pupilFeeSummaries(tx, p.schoolId, ids),
      ]);
      return people
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
        .map((u) => ({ studentId: u.id, studentName: u.name, paidWindowDays: PUPIL_FEE_PAID_WINDOW_DAYS, currencies: sums.get(u.id) ?? [] }));
    });
  }
}
