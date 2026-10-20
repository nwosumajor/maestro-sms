// =============================================================================
// SearchService — in-tenant global "jump to" search across modules
// =============================================================================
// A single omnibox that federates a few high-value entities: students, staff,
// classes and invoices. Each category is included ONLY when the caller holds
// the relevant read permission, and results stay tenant-isolated (RLS) and
// relationship-scoped where the module already scopes (students: whole-school
// staff see all, teachers their classes; a parent/student never searches other
// families). Read-only, capped per category, returns typed hits with a link.
// =============================================================================

import { Inject, Injectable } from "@nestjs/common";
import { inFinanceReadScope } from "@sms/types";
import { classIdsTaughtBy, studentIdsTaughtBy } from "../common/teaches";
import { ON_ROLL_STUDENT } from "../common/student-scope";
import type { SearchResultDto, SearchHitDto, SearchCategoryDto } from "@sms/types";
import {
  TENANT_DATABASE,
  type Principal,
  type TenantContext,
  type TenantDatabase,
  type TenantTx,
} from "../integrity/integrity.foundation";
import { likeLiteral } from "../common/like-literal";

const PER_CATEGORY = 6;
// Kept in step with LmsService.ROSTER_WIDE_ROLES, which decides the same
// question for /students and /classes: search that disagrees with the page it
// links to is the drift this scoping is meant to prevent — head_teacher listing
// 31 classes on /classes and none in the omnibox is a bug either way round.
// The two sets are not identical, and that is deliberate: `accountant` is here
// for invoice lookup but holds no class.read, so the categories below gate them
// out by permission anyway.
const ROSTER_WIDE = new Set([
  "school_admin",
  "principal",
  "board",
  "accountant",
  // The rest of the finance tier, for the same invoice lookup as accountant.
  "bursar",
  "cashier",
  "auditor",
  "hr_clerk",
  "hr_manager",
  "junior_admin",
  "head_teacher",
]);
const STAFF_WIDE = new Set(["school_admin", "principal"]);

@Injectable()
export class SearchService {
  constructor(@Inject(TENANT_DATABASE) private readonly db: TenantDatabase) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  /**
   * Turn one category's page into hits plus an HONEST statement of how many
   * matched — ONE definition, because four categories each getting this right
   * separately is four chances to get it wrong.
   *
   * Every category reads `PER_CATEGORY + 1` rows. That extra row is the whole
   * trick: it says "there is more" for the price of one row, so the expensive
   * part — an ILIKE count over the school's whole roll — runs ONLY when there
   * actually is more to count. A search matching three pupils pays nothing to
   * be told it matched three.
   */
  private async summarise<T>(
    kind: SearchHitDto["kind"],
    rows: T[],
    countAll: () => Promise<number>,
    seeAllHref: string | null,
  ): Promise<{ page: T[]; category: SearchCategoryDto }> {
    const more = rows.length > PER_CATEGORY;
    const page = more ? rows.slice(0, PER_CATEGORY) : rows;
    const total = more ? await countAll() : page.length;
    return { page, category: { kind, shown: page.length, total, seeAllHref } };
  }

  private has(p: Principal, perm: string): boolean {
    return p.permissions.includes(perm);
  }

  async search(p: Principal, rawQuery: string): Promise<SearchResultDto> {
    const q = rawQuery.trim();
    if (q.length < 2) return { query: q, hits: [], categories: [] };
    const like = { contains: likeLiteral(q), mode: "insensitive" as const };

    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const hits: SearchHitDto[] = [];
      const categories: SearchCategoryDto[] = [];

      // --- students (relationship-scoped) ---
      //
      // GATED ON WHAT THE DESTINATION REQUIRES, not on anything that implies an
      // interest in pupils. This read `student.profile.read || grade.read ||
      // class.read` and then linked to /students/:id, which requires
      // `student.profile.read` alone — so board, head_teacher, hr_clerk and
      // hr_manager were all offered pupils they could not open. Verified live
      // before the fix: a board member searching "Volume" got six pupils back
      // and the first one answered 403.
      //
      // This is the same defect the class category below was fixed for, and the
      // header of this file claims the whole scoping exists to prevent it. A
      // result that cannot be opened is worse than no result: it tells a user
      // the record exists and that they are being refused it.
      if (this.has(p, "student.profile.read")) {
        const studentIds = await this.visibleStudentIds(tx, p);
        const where = studentIds === "all"
          ? { ...ON_ROLL_STUDENT, name: like }
          : { id: { in: studentIds }, name: like };
        // ORDERED, and by a TOTAL order. There was no `orderBy` at all, so the
        // six offered were whichever six Postgres happened to return — stable
        // in practice and explicable by nothing the reader can see. A roll holds
        // fifty pupils called "Adebayo Bola"; `name` alone is not a total order,
        // so `id` decides the rest and the same search always answers the same.
        const rows = await tx.user.findMany({
          where,
          select: { id: true, name: true, email: true },
          orderBy: [{ name: "asc" }, { id: "asc" }],
          take: PER_CATEGORY + 1,
        });
        const { page: students, category } = await this.summarise(
          "student",
          rows,
          () => tx.user.count({ where }),
          `/students?q=${encodeURIComponent(q)}`,
        );
        if (students.length > 0) categories.push(category);
        for (const s of students) {
          hits.push({ kind: "student", id: s.id, title: s.name, subtitle: s.email, href: `/students/${s.id}` });
        }
      }

      // --- staff (staff-wide only) ---
      //
      // The link follows the caller. Every hit pointed at /admin/roles, which
      // requires `rbac.manage` — so an HR clerk, who searches staff as their
      // actual job, was handed results that bounced them to the dashboard.
      // Sending them to the HR record instead keeps the capability rather than
      // removing it, which is the right trade when the person has a legitimate
      // reason to look and somewhere legitimate to look at.
      const canManageRoles = p.roles.some((r) => STAFF_WIDE.has(r)) || this.has(p, "rbac.manage");
      const canReadHr = this.has(p, "hr.read");
      if (canManageRoles || canReadHr) {
        const staffWhere = { name: like, roles: { some: { role: { name: { notIn: ["student", "parent"] } } } } };
        const staffRows = await tx.user.findMany({
          where: staffWhere,
          select: { id: true, name: true, email: true, roles: { select: { role: { select: { name: true } } } } },
          orderBy: [{ name: "asc" }, { id: "asc" }],
          take: PER_CATEGORY + 1,
        });
        const { page: staff, category: staffCat } = await this.summarise(
          "staff",
          staffRows,
          () => tx.user.count({ where: staffWhere }),
          // Only where the caller can actually open it — the same rule the hit's
          // own href follows two lines down.
          canReadHr ? `/hr?q=${encodeURIComponent(q)}` : null,
        );
        if (staff.length > 0) categories.push(staffCat);
        for (const u of staff) {
          const roleNames = u.roles.map((r: { role: { name: string } }) => r.role.name).join(", ");
          hits.push({
            kind: "staff",
            id: u.id,
            title: u.name,
            subtitle: roleNames || u.email,
            href: canManageRoles ? "/admin/roles" : `/hr/staff/${u.id}`,
          });
        }
      }

      // --- classes (relationship-scoped, like students above) ---
      // This category used to be a bare `class.read` check with NO narrowing, so
      // a PARENT searching "vol" got all six of the school's VOL classes back —
      // every class name and id in the school, none of them their child's. The
      // rows behind them were safe (getClassInfo 404s a non-member, the roster
      // needs enrollment.read), which made it worse rather than better: search
      // offered six results whose links open a page that silently shows nothing.
      //
      // The link follows the caller here too. A class hit pointed at
      // /timetable, which requires `timetable.read` — and head_teacher,
      // hr_clerk and hr_manager hold `class.read` WITHOUT it, so the narrowing
      // was right and the destination was still shut. /classes takes exactly
      // `class.read`, which is the permission that let them see the row at all.
      if (this.has(p, "class.read")) {
        const canOpenTimetable = this.has(p, "timetable.read");
        const classIds = await this.visibleClassIds(tx, p);
        if (classIds === "all" || classIds.length > 0) {
          const where = classIds === "all" ? { name: like } : { name: like, id: { in: classIds } };
          const classRows = await tx.class.findMany({
            where,
            select: { id: true, name: true },
            orderBy: [{ name: "asc" }, { id: "asc" }],
            take: PER_CATEGORY + 1,
          });
          const { page: classes, category: classCat } = await this.summarise(
            "class",
            classRows,
            () => tx.class.count({ where }),
            // /classes takes no `?q=`, so there is no honest "see all" to offer.
            null,
          );
          if (classes.length > 0) categories.push(classCat);
          for (const c of classes) {
            hits.push({
              kind: "class",
              id: c.id,
              title: c.name,
              subtitle: null,
              href: canOpenTimetable ? `/timetable?classId=${c.id}` : "/classes",
            });
          }
        }
      }

      // --- invoices (fee.read; scoped to visible students for non-billing-wide) ---
      if (this.has(p, "fee.read")) {
        // The finance read scope — junior_admin records payments and could not
        // find the invoice to record one against.
        const billingWide = inFinanceReadScope(p.roles);
        const scopedIds = billingWide ? null : await this.visibleStudentIds(tx, p);
        const where =
          scopedIds && scopedIds !== "all"
            ? { reference: like, studentId: { in: scopedIds } }
            : { reference: like };
        const invoiceRows = await tx.invoice.findMany({
          where,
          select: { id: true, reference: true, status: true },
          // A reference is unique enough to be a total order on its own; `id`
          // costs nothing and removes the question.
          orderBy: [{ reference: "asc" }, { id: "asc" }],
          take: PER_CATEGORY + 1,
        });
        const { page: invoices, category: invCat } = await this.summarise(
          "invoice",
          invoiceRows,
          () => tx.invoice.count({ where }),
          null,
        );
        if (invoices.length > 0) categories.push(invCat);
        for (const inv of invoices) {
          hits.push({ kind: "invoice", id: inv.id, title: inv.reference, subtitle: inv.status, href: `/fees/${inv.id}` });
        }
      }

      return { query: q, hits, categories };
    });
  }

  /** "all" (whole-school staff) or the concrete class ids a relationship-scoped
   *  caller belongs to: classes they teach, are enrolled in, or their children
   *  are enrolled in. Mirrors LmsService.visibleClasses — a class the caller
   *  cannot open must not be offered to them as a search result. */
  private async visibleClassIds(tx: TenantTx, p: Principal): Promise<string[] | "all"> {
    if (p.roles.some((r) => ROSTER_WIDE.has(r))) return "all";
    const ids = new Set<string>();
    const taught = await classIdsTaughtBy(tx, p.userId).then((ids: string[]) => ids.map((classId) => ({ classId })));
    taught.forEach((t: { classId: string }) => ids.add(t.classId));
    const subjectTaught = await tx.classSubjectTeacher.findMany({ where: { teacherId: p.userId }, select: { classId: true } });
    subjectTaught.forEach((t: { classId: string }) => ids.add(t.classId));
    const supervised = await tx.class.findMany({ where: { supervisorId: p.userId }, select: { id: true } });
    supervised.forEach((c: { id: string }) => ids.add(c.id));
    // Own enrolments (a student) and their CHILDREN's (a parent) — deliberately
    // NOT visibleStudentIds, which for a teacher also contains the pupils they
    // teach. Following that set back to enrolments would hand a teacher every
    // OTHER class those pupils sit in, which is wider than LmsService allows.
    const family = new Set<string>();
    if (p.roles.includes("student")) family.add(p.userId);
    const kids = await tx.parentChild.findMany({ where: { parentId: p.userId }, select: { studentId: true } });
    kids.forEach((k: { studentId: string }) => family.add(k.studentId));
    if (family.size > 0) {
      const enr = await tx.enrollment.findMany({
        where: { studentId: { in: [...family] } },
        select: { classId: true },
        distinct: ["classId"],
      });
      enr.forEach((e: { classId: string }) => ids.add(e.classId));
    }
    return [...ids];
  }

  /** "all" (whole-school staff) or the concrete id set a relationship-scoped
   *  caller may see (own children / own classes / self). */
  private async visibleStudentIds(tx: TenantTx, p: Principal): Promise<string[] | "all"> {
    if (p.roles.some((r) => ROSTER_WIDE.has(r))) return "all";
    const ids = new Set<string>();
    if (p.roles.includes("student")) ids.add(p.userId);
    const kids = await tx.parentChild.findMany({ where: { parentId: p.userId }, select: { studentId: true } });
    kids.forEach((k: { studentId: string }) => ids.add(k.studentId));
    // ALL THREE teaching links — see common/teaches.ts. This asked
    // `class_teacher` alone, so a subject teacher searching for a pupil they
    // teach every day found nothing, while `visibleClassIds` directly below
    // already consulted all three and found their CLASS.
    for (const id of await studentIdsTaughtBy(tx, p.userId)) ids.add(id);
    return [...ids];
  }
}
