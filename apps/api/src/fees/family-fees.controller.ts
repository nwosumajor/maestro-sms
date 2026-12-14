// =============================================================================
// A family's fees at a glance — route (finance stage 8a)
// =============================================================================
// `GET /fees/family-summary`: per child the caller is the guardian of (or, for
// a pupil, themself), per currency — owed, late, awaiting approval, paid
// lately, credit held, and the next bill due. Relationship-scoped in the
// service; anybody with no children here gets an empty list, never another
// family's figures.
// =============================================================================

import { mayStartPaymentFor } from "./payer";
import { Controller, Get, Inject, NotFoundException, Param, ParseUUIDPipe } from "@nestjs/common";
import { FEES_PERMISSIONS, MODULES, type ClassFeeStatusDto, type FamilyBillsDto, type PupilFeeSummaryDto } from "@sms/types";
import { RequireModule } from "../auth/require-module.decorator";
import { RequirePermission } from "../auth/require-permission.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import { AUDIT_LOG_SERVICE, TENANT_DATABASE, type AuditLogService, type Principal, type TenantDatabase } from "../integrity/integrity.foundation";
import { PUPIL_FEE_PAID_WINDOW_DAYS, pupilFeeSummaries } from "./pupil-fee-summary";
import { netPaidByInvoice } from "./net-paid";
import { OPEN_INVOICE_STATUSES, pendingByInvoice } from "./open-invoices";
import { MAX_BILLS_PER_CHECKOUT } from "./payment-gateway.service";

@RequireModule(MODULES.FEES)
@Controller("fees")
export class FamilyFeesController {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
  ) {}

  /**
   * Whether each pupil in the caller's FORM class has fees overdue (stage 8e,
   * decision D4) — so a class teacher can have the quiet word a school expects
   * of them without being handed a family's figures.
   *
   * WHO: the class's NAMED supervisor only — the person whose register it is
   * (`canTakeRegister`'s rule without its cover role). A subject teacher, or a
   * teacher of another class, gets 404, as for a class they cannot see.
   * WHAT: a yes/no per pupil ACTIVE on the roll, from the same rule as the
   * family's own summary (`pupilFeeSummaries`), so the two cannot disagree.
   * Never an amount, a bill or a currency. Audited: it is a fact about a minor.
   */
  @Get("class/:classId/status")
  @RequirePermission(FEES_PERMISSIONS.FEE_STATUS_READ)
  classStatus(@CurrentPrincipal() p: Principal, @Param("classId", new ParseUUIDPipe()) classId: string): Promise<ClassFeeStatusDto> {
    return this.db.runAsTenant({ schoolId: p.schoolId, userId: p.userId }, async (tx) => {
      const klass = await tx.class.findFirst({ where: { id: classId }, select: { supervisorId: true } });
      if (!klass || klass.supervisorId !== p.userId) throw new NotFoundException("Not found");
      const roll = await tx.enrollment.findMany({ where: { classId, status: "ACTIVE" }, select: { studentId: true }, distinct: ["studentId"] });
      const ids = roll.map((r) => r.studentId);
      const sums = await pupilFeeSummaries(tx, p.schoolId, ids);
      const pupils = ids.map((studentId) => ({
        studentId,
        feesOverdue: (sums.get(studentId) ?? []).some((c) => c.overdueMinor > 0),
      }));
      await this.audit.record(
        { actorId: p.userId, action: "fee.status.read", entity: "class", entityId: classId, schoolId: p.schoolId, metadata: { pupils: pupils.length } },
        tx,
      );
      return { classId, pupils };
    });
  }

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

  /** One child's open bills, to choose what to pay in one checkout (stage 8b).
   *  The caller's own child, or a pupil themself — 404 otherwise. */
  @Get("family/:studentId/bills")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  bills(@CurrentPrincipal() p: Principal, @Param("studentId") studentId: string): Promise<FamilyBillsDto> {
    return this.db.runAsTenantReadOnly({ schoolId: p.schoolId, userId: p.userId }, async (tx) => {
      // The SAME rule every payment door applies (fees/payer.ts): this page
      // exists only to start a checkout.
      if (!(await mayStartPaymentFor(tx, p, studentId))) throw new NotFoundException("Not found");
      const [pupil, invoices] = await Promise.all([
        tx.user.findFirst({ where: { id: studentId }, select: { name: true } }),
        tx.invoice.findMany({
          where: { studentId, status: { in: [...OPEN_INVOICE_STATUSES] } },
          select: { id: true, reference: true, currency: true, dueDate: true, totalMinor: true },
          // Oldest due first — the order the money goes if the family keeps it.
          orderBy: [{ dueDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
        }),
      ]);
      if (!pupil) throw new NotFoundException("Not found");
      const ids = invoices.map((i) => i.id);
      const [paid, pending] = await Promise.all([
        ids.length ? netPaidByInvoice(tx, { invoiceId: { in: ids } }) : Promise.resolve(new Map<string, number>()),
        pendingByInvoice(tx, ids),
      ]);
      return {
        studentId,
        studentName: pupil.name,
        maxPerCheckout: MAX_BILLS_PER_CHECKOUT,
        bills: invoices
          .map((i) => {
            const paidMinor = paid.get(i.id) ?? 0;
            return {
              invoiceId: i.id,
              reference: i.reference,
              currency: i.currency,
              dueOn: i.dueDate.toISOString().slice(0, 10),
              totalMinor: i.totalMinor,
              paidMinor,
              pendingMinor: pending.get(i.id) ?? 0,
              // What the checkout charges — the same figure the one-bill
              // checkout uses, so choosing one bill here or there costs the same.
              toPayMinor: Math.max(0, i.totalMinor - paidMinor),
            };
          })
          .filter((b) => b.toPayMinor > 0),
      };
    });
  }
}
