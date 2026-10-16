// =============================================================================
// ParentService — the consolidated "my children" overview
// =============================================================================
// One read that gathers, for each LINKED child (ParentChild is the ONLY scope —
// Golden Rule: every parent-facing query joins through it): current class,
// attendance counts, PUBLISHED term-grade averages for the current session,
// discipline complaints about the child, their task assignments, and the
// outstanding fee balance. Guardian-appropriate only: no draft grades, no
// integrity telemetry, no other family's rows. The read touches minors' PII,
// so it is audit-logged (Golden Rule #5). Inside a tenant tx (RLS backstop).
// =============================================================================

import { FAMILY_DISCLOSED_COMPLAINT_STATUSES } from "../discipline/discipline.service";
import { currentTermWindow, unrecordedCount } from "../attendance/roll";
import { Inject, Injectable } from "@nestjs/common";
import { averageOf } from "@sms/types";
import type {
  ChildOverviewDto,
  ChildGradesSummaryDto,
  FamilyOverviewDto,
} from "@sms/types";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
} from "../integrity/integrity.foundation";

const OPEN_INVOICE_STATUSES = ["ISSUED", "PARTIALLY_PAID"] as const;

@Injectable()
export class ParentService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  async getFamilyOverview(p: Principal): Promise<FamilyOverviewDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      // SECURITY: the ParentChild join IS the authorization — nothing else.
      const links = await tx.parentChild.findMany({
        where: { parentId: p.userId },
        select: { studentId: true },
      });
      const childIds = links.map((l) => l.studentId);
      if (childIds.length === 0) return { children: [] };

      const session = await tx.academicSession.findFirst({
        where: { isCurrent: true },
        select: { id: true, name: true },
      });
      const terms = session
        ? await tx.term.findMany({
            where: { sessionId: session.id },
            orderBy: { sequence: "asc" },
            select: { id: true, name: true },
          })
        : [];

      const termWindow = await currentTermWindow(tx);
      // One per child, bounded by the family — never by the school.
      const unrecordedByChild = new Map(
        await Promise.all(childIds.map(async (id) => [id, await unrecordedCount(tx, id, termWindow)] as const)),
      );
      const [children, enrollments, attendance, results, complaints, assignments, invoices] =
        await Promise.all([
          // `exitedAt` too: a departed pupil has no ACTIVE enrolment, so their class
          // goes null and reads exactly like a pupil whose class was never set.
          tx.user.findMany({
            where: { id: { in: childIds } },
            select: { id: true, name: true, exitedAt: true, status: true },
          }),
          tx.enrollment.findMany({
            where: { studentId: { in: childIds }, status: "ACTIVE" },
            select: { studentId: true, classId: true },
          }),
          // THE CURRENT TERM, as the report card and the attendance page count it.
          // This was all-time, so a parent read one percentage here and another
          // on the report card for the same child.
          tx.attendanceRecord.groupBy({
            by: ["studentId", "status"],
            where: { studentId: { in: childIds }, ...(termWindow ? { date: { gte: termWindow.from, lte: termWindow.to } } : {}) },
            _count: { _all: true },
          }),
          session
            ? tx.subjectResult.findMany({
                where: { studentId: { in: childIds }, sessionId: session.id, status: "PUBLISHED" },
                select: { studentId: true, termId: true, total: true },
              })
            : Promise.resolve([]),
          tx.disciplineComplaint.findMany({
            // DECIDED complaints only — what the discipline module itself
            // discloses to a family, from its own constant (finding F28). This
            // returned every complaint, OPEN and IN_REVIEW included, with the
            // filer's own free-text subject, to every guardian of the accused.
            where: {
              againstId: { in: childIds },
              againstType: "STUDENT",
              status: { in: [...FAMILY_DISCLOSED_COMPLAINT_STATUSES] },
            },
            orderBy: { createdAt: "desc" },
            select: { id: true, subject: true, status: true, createdAt: true, againstId: true },
          }),
          tx.taskAssignment.findMany({
            where: { assigneeId: { in: childIds } },
            orderBy: { updatedAt: "desc" },
            take: 100,
            select: {
              id: true,
              assigneeId: true,
              status: true,
              task: { select: { title: true, dueAt: true } },
            },
          }),
          tx.invoice.findMany({
            where: { studentId: { in: childIds }, status: { in: [...OPEN_INVOICE_STATUSES] } },
            select: {
              studentId: true,
              totalMinor: true,
              payments: { where: { status: "POSTED" }, select: { amountMinor: true, kind: true } },
            },
          }),
        ]);

      const classIds = [...new Set(enrollments.map((e) => e.classId))];
      const classes = await tx.class.findMany({
        where: { id: { in: classIds } },
        select: { id: true, name: true },
      });
      const classNameById = new Map(classes.map((c) => [c.id, c.name]));
      const classByStudent = new Map(enrollments.map((e) => [e.studentId, e.classId]));

      const out: ChildOverviewDto[] = children
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((child) => {
          // Attendance counts for the current term (all history when none is set).
          const count = (status: string) =>
            attendance.find((a) => a.studentId === child.id && a.status === status)?._count._all ?? 0;
          const present = count("PRESENT");
          const absent = count("ABSENT");
          const late = count("LATE");
          const excused = count("EXCUSED");
          const total = present + absent + late + excused;

          // Published grade averages for the current session, term by term.
          let grades: ChildGradesSummaryDto | null = null;
          if (session) {
            const mine = results.filter((r) => r.studentId === child.id);
            const termAverages = terms.map((t) => ({
              termId: t.id,
              termName: t.name,
              average: averageOf(
                mine.filter((r) => r.termId === t.id).map((r) => r.total).filter((v): v is number => v !== null),
              ),
            }));
            const termVals = termAverages.map((t) => t.average).filter((v): v is number => v !== null);
            grades = {
              sessionId: session.id,
              sessionName: session.name,
              termAverages,
              sessionAverage: averageOf(termVals),
            };
          }

          // Outstanding fees: sum of open invoices minus their posted payments
          // (REFUND rows subtract from paid, mirroring FeesService).
          const myInvoices = invoices.filter((i) => i.studentId === child.id);
          const outstandingMinor = myInvoices.reduce((sum, inv) => {
            const paid = inv.payments.reduce(
              (s, pay) => s + (pay.kind === "REFUND" ? -pay.amountMinor : pay.amountMinor),
              0,
            );
            return sum + Math.max(0, inv.totalMinor - paid);
          }, 0);

          return {
            studentId: child.id,
            studentName: child.name,
            className: classNameById.get(classByStudent.get(child.id) ?? "") ?? null,
            // Only for a pupil the school has actually exited — a null status
            // or an ACTIVE one is on roll, and reporting a date for either
            // would tell a family their child had left.
            exitedAt: child.status === "ACTIVE" ? null : (child.exitedAt ?? null),
            attendance: {
              present, absent, late, excused, total,
              // Same rule as the card, kept to one decimal place here because a
              // parent's own child is a small denominator and a whole number
              // rounds too hard.
              pct: total > 0 ? Math.round(((present + late) / total) * 1000) / 10 : null,
              unrecorded: unrecordedByChild.get(child.id) ?? 0,
              from: termWindow ? termWindow.from.toISOString().slice(0, 10) : null,
              to: termWindow ? termWindow.to.toISOString().slice(0, 10) : null,
            },
            grades,
            discipline: complaints
              .filter((c) => c.againstId === child.id)
              .slice(0, 5)
              .map((c) => ({ id: c.id, subject: c.subject, status: c.status, createdAt: c.createdAt })),
            tasks: assignments
              .filter((a) => a.assigneeId === child.id)
              .slice(0, 5)
              .map((a) => ({
                id: a.id,
                title: a.task.title,
                assignmentStatus: a.status,
                dueAt: a.task.dueAt,
              })),
            fees: { outstandingMinor, unpaidInvoices: myInvoices.length },
          };
        });

      // Guardian read of minors' records — audited (Golden Rule #5).
      await this.audit.record(
        {
          actorId: p.userId,
          action: "family.overview.read",
          entity: "parent_child",
          entityId: p.userId,
          schoolId: p.schoolId,
          metadata: { children: childIds.length },
        },
        tx,
      );
      return { children: out };
    });
  }
}
