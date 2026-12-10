// =============================================================================
// GuardianDirectoryService — every parent in the school and the children
// linked to each
// =============================================================================
// Onboarding CREATES the links and nothing showed them afterwards: a school
// could not answer "who are this child's guardians?" or "which parent has no
// child linked?" without opening pupils one at a time.
//
// Built the way every list in this codebase has to be (CLAUDE.md, "Lists,
// queues and scale"):
//   * PAGED in SQL with a TOTAL order (name, then id) — a parent roll only grows;
//   * SEARCH runs in SQL over the whole roll, including a child's name or
//     admission number, so "find the guardian of Ada" works on page 1;
//   * two counts no filter narrows (all parents, parents with no child) so a
//     filtered page never reads as the whole school;
//   * a fixed number of queries per page — the children and their current
//     class are read in ONE batch each, never a query per parent.
//
// SECURITY: a map of which adult is linked to which child is minors' data
// (Golden Rule #5), so every read is audited, with the search that produced it.
// It runs under the tenant GUC, so RLS confines it to the caller's school.
// =============================================================================

import { Inject, Injectable } from "@nestjs/common";
import type { Prisma } from "@sms/db";
import { deliverableEmail, type GuardianDirectoryPageDto } from "@sms/types";
import { likeLiteral } from "../common/like-literal";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantDatabase,
} from "../integrity/integrity.foundation";

export const GUARDIAN_DIRECTORY_PAGE_SIZE = 50;
/** Longest search string honoured — a search box, not a document. */
const MAX_QUERY_LENGTH = 100;

/**
 * Which parents a page lists.
 *   CURRENT  — at least one linked child still at the school (the default).
 *   ALL      — every parent account, former families included.
 *   UNLINKED — no child linked at all.
 *
 * CURRENT is the default because of what ten years does to this list:
 * measured on a school ten years in, 14,000 of 20,000 pupils had left, and a
 * name-ordered list of every parent buried the families a school deals with
 * today under the ones it no longer does. Former families stay one click
 * away — a records request years later is a legitimate reason to look.
 */
export type GuardianDirectoryView = "CURRENT" | "ALL" | "UNLINKED";

export interface GuardianDirectoryQuery {
  q?: string;
  page?: number;
  view?: GuardianDirectoryView;
}

const IS_PARENT: Prisma.UserWhereInput = { roles: { some: { role: { name: "parent" } } } };
const HAS_CURRENT_CHILD: Prisma.UserWhereInput = { parentLinks: { some: { student: { status: "ACTIVE" } } } };
const HAS_NO_CHILD: Prisma.UserWhereInput = { parentLinks: { none: {} } };

export function guardianDirectoryWhere(query: GuardianDirectoryQuery): Prisma.UserWhereInput {
  const q = (query.q ?? "").trim().slice(0, MAX_QUERY_LENGTH);
  const view = query.view ?? "CURRENT";
  const and: Prisma.UserWhereInput[] = [IS_PARENT];
  if (view === "CURRENT") and.push(HAS_CURRENT_CHILD);
  if (view === "UNLINKED") and.push(HAS_NO_CHILD);
  if (q) {
    // Typed text is TEXT: a "%" or "_" must not become a wildcard (gate
    // typed-text-is-not-a-pattern).
    const has = { contains: likeLiteral(q), mode: "insensitive" as const };
    and.push({
      OR: [
        { name: has },
        { email: has },
        { contactEmail: has },
        { phone: has },
        {
          parentLinks: {
            some: {
              student: {
                OR: [{ name: has }, { studentProfile: { admissionNumber: has } }],
              },
            },
          },
        },
      ],
    });
  }
  return { AND: and };
}

@Injectable()
export class GuardianDirectoryService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
  ) {}

  async list(p: Principal, query: GuardianDirectoryQuery): Promise<GuardianDirectoryPageDto> {
    const page = Math.max(1, Math.floor(query.page ?? 1) || 1);
    const pageSize = GUARDIAN_DIRECTORY_PAGE_SIZE;
    const where = guardianDirectoryWhere(query);

    return this.db.runAsTenant({ schoolId: p.schoolId, userId: p.userId }, async (tx) => {
      // With no search, this view's total IS one of the three tab counts —
      // asking twice would pay the dearest count (current families) twice.
      const view = query.view ?? "CURRENT";
      const searching = Boolean((query.q ?? "").trim());
      const countCurrent = () => tx.user.count({ where: { AND: [IS_PARENT, HAS_CURRENT_CHILD] } });
      const countUnlinked = () => tx.user.count({ where: { AND: [IS_PARENT, HAS_NO_CHILD] } });
      const countAll = () => tx.user.count({ where: IS_PARENT });
      const [allParents, currentParents, unlinkedParents, searched, parents] = await Promise.all([
        countAll(),
        countCurrent(),
        countUnlinked(),
        searching ? tx.user.count({ where }) : Promise.resolve(null),
        tx.user.findMany({
          where,
          orderBy: [{ name: "asc" }, { id: "asc" }],
          skip: (page - 1) * pageSize,
          take: pageSize,
          select: {
            id: true,
            name: true,
            email: true,
            contactEmail: true,
            loginEmailGenerated: true,
            phone: true,
            status: true,
            parentLinks: {
              orderBy: [{ student: { name: "asc" } }, { studentId: "asc" }],
              select: {
                relationship: true,
                student: {
                  select: { id: true, name: true, status: true, studentProfile: { select: { admissionNumber: true } } },
                },
              },
            },
          },
        }),
      ]);

      const total =
        searched ?? (view === "ALL" ? allParents : view === "UNLINKED" ? unlinkedParents : currentParents);

      // Each child's CURRENT class, in one read for the whole page.
      const childIds = [...new Set(parents.flatMap((u) => u.parentLinks.map((l) => l.student.id)))];
      const enrolments = childIds.length
        ? await tx.enrollment.findMany({
            where: { studentId: { in: childIds }, status: "ACTIVE" },
            orderBy: [{ enrolledAt: "desc" }, { id: "asc" }],
            select: { studentId: true, class: { select: { name: true } } },
          })
        : [];
      const classOf = new Map<string, string>();
      for (const e of enrolments) if (!classOf.has(e.studentId)) classOf.set(e.studentId, e.class.name);

      await this.audit.record(
        {
          actorId: p.userId,
          action: "guardian.directory.read",
          entity: "parent_child",
          entityId: p.schoolId,
          schoolId: p.schoolId,
          metadata: {
            q: query.q?.trim() || null,
            view: query.view ?? "CURRENT",
            page,
            parentsShown: parents.length,
            childrenShown: childIds.length,
          },
        },
        tx,
      );

      return {
        items: parents.map((u) => ({
          id: u.id,
          name: u.name,
          signInId: u.email,
          email: deliverableEmail(u),
          phone: u.phone,
          status: u.status,
          children: u.parentLinks.map((l) => ({
            id: l.student.id,
            name: l.student.name,
            relationship: l.relationship,
            admissionNumber: l.student.studentProfile?.admissionNumber ?? null,
            className: classOf.get(l.student.id) ?? null,
            status: l.student.status,
          })),
        })),
        total,
        page,
        pageSize,
        view: query.view ?? "CURRENT",
        allParents,
        currentParents,
        unlinkedParents,
      };
    });
  }
}
