// =============================================================================
// FeeDiscountService — standing discounts (finance stage 3)
// =============================================================================
// Plan: docs/plans/INVOICE-PAYMENT-EXTENSION.md §5.3, §7.1.
//
//   request (fee.manage) → a STUDENT_DISCOUNT_APPROVAL request a DIFFERENT fee
//   approver decides → ACTIVE → applied to every bill a fee schedule GENERATES
//   for the pupil in its period → ENDED when the school says so
//
// Rules a change is taken against:
//   - APPLIED AT GENERATION ONLY. A bill already raised is never re-priced by
//     a discount approved later — it is corrected by a credit note. A bill is
//     a record; re-pricing it after a family has read it is editing a record.
//   - THE APPROVER SEES WHAT IT RESTS ON. A SIBLING discount is checked when
//     requested (a guardian shared with another pupil on roll) and a
//     STAFF_CHILD one against the staff register; what was found is stored as
//     `evidence` and is in the approver's summary.
//   - THE SAME DISCOUNT CANNOT BE LIVE TWICE: a partial unique index (migration
//     20270603000000); the service checks first so the refusal says which.
//   - ENDING IS ONE PERSON. Ending a discount stops the school giving money
//     away — the restrictive direction — so it needs no second signature.
//     Granting one always does.
//   - Finance read scope sees discounts; anyone else gets 404.
// =============================================================================

import { pupilNoticeFor } from "./bill-facts";
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { Prisma } from "@sms/db";
import {
  FEES_PERMISSIONS,
  NON_SCHOOL_STAFF_ROLE_NAMES,
  STUDENT_DISCOUNT_APPROVAL_CHAIN,
  STUDENT_DISCOUNT_LABELS,
  STUDENT_DISCOUNT_STATUSES,
  describeDiscountTerms,
  formatMoney,
  inFinanceReadScope,
  studentDiscountProblems,
  type DiscountPupilSearchDto,
  type StudentDiscountDto,
  type StudentDiscountOptionsDto,
  type StudentDiscountPageDto,
  type StudentDiscountStatusValue,
  type StudentDiscountTypeValue,
} from "@sms/types";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
  type TenantTx,
} from "../integrity/integrity.foundation";
import { WorkflowService } from "../workflow/workflow.service";
import { WorkflowHooksService, type FinalizedRequest } from "../workflow/workflow-hooks.service";
import { NotificationService } from "../notifications/notification.service";
import { SchoolRegionService } from "../foundation/school-region.service";
import { hasSecondApprover, noSecondApproverMessage } from "../common/approvers";
import { ON_ROLL_STUDENT } from "../common/student-scope";
import { likeLiteral } from "../common/like-literal";

const PAGE_SIZE = 25;
/** Pupils a picker search returns; the total says how many more matched. */
const PICKER_LIMIT = 20;

/** A current member of THIS school's staff: active, holding a role that is not
 *  pupil, guardian or platform (`NON_SCHOOL_STAFF_ROLE_NAMES`, by exclusion so
 *  a role seeded tomorrow is staff without a change here). */
const STAFF_MEMBER: Prisma.UserWhereInput = {
  status: "ACTIVE",
  roles: { some: { role: { name: { notIn: [...NON_SCHOOL_STAFF_ROLE_NAMES] } } } },
};

type ApprovalPayload = { discountId: string; summary: string };

export interface RequestDiscountInput {
  studentId: string;
  discountType: StudentDiscountTypeValue;
  amountMinor?: number | null;
  percentBp?: number | null;
  maxAmountMinor?: number | null;
  categoryId?: string | null;
  sessionId: string;
  termId?: string | null;
  reason: string;
  /** STAFF_CHILD only, when no guardian linked to the pupil is on the staff
   *  (a member of staff often has no parent account): the staff member the
   *  request is made for. Checked to BE staff; the relationship is the
   *  approver's judgement, and the evidence says so. */
  staffUserId?: string | null;
}

type DiscountRow = Prisma.StudentDiscountGetPayload<{
  include: { session: { select: { name: true } }; term: { select: { name: true } }; category: { select: { name: true } } };
}>;

@Injectable()
export class FeeDiscountService {
  private readonly logger = new Logger("FeeDiscount");

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly workflow: WorkflowService,
    hooks: WorkflowHooksService,
    private readonly notifications: NotificationService,
    private readonly region: SchoolRegionService,
  ) {
    // Finalised IN the approval's transaction: if the discount is no longer
    // awaiting this decision, the approval itself rolls back with the reason.
    hooks.onFinalized(async (tx, req) => {
      if (req.type !== "STUDENT_DISCOUNT_APPROVAL") return;
      await this.onDecided(tx, req);
    });
    hooks.onCommitted(async (req) => {
      if (req.type !== "STUDENT_DISCOUNT_APPROVAL") return;
      await this.afterDecided(req);
    });
  }

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  /** SIGHT of the school's discounts: the finance read scope; 404 otherwise. */
  private assertCanSee(p: Principal): void {
    if (!inFinanceReadScope(p.roles)) throw new NotFoundException("Not found");
  }

  private canManage(p: Principal): boolean {
    return p.permissions.includes(FEES_PERMISSIONS.FEE_MANAGE);
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  async options(p: Principal): Promise<StudentDiscountOptionsDto> {
    this.assertCanSee(p);
    const { currency } = await this.region.forSchool(p.schoolId);
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const [sessions, categories, staff] = await Promise.all([
        tx.academicSession.findMany({
          orderBy: [{ startDate: { sort: "desc", nulls: "last" } }, { name: "desc" }],
          select: {
            id: true,
            name: true,
            isCurrent: true,
            terms: { orderBy: { sequence: "asc" }, select: { id: true, name: true, isCurrent: true } },
          },
        }),
        tx.feeCategory.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true, active: true } }),
        tx.user.findMany({ where: STAFF_MEMBER, orderBy: [{ name: "asc" }, { id: "asc" }], select: { id: true, name: true } }),
      ]);
      return { sessions, categories, staff, currency };
    });
  }

  /**
   * Pupils ON ROLL matching a name, for the request form — at most
   * PICKER_LIMIT, with the total. The form used to receive the whole roll on
   * every page load; this is one bounded query per search instead.
   */
  async searchPupils(p: Principal, q: string): Promise<DiscountPupilSearchDto> {
    this.assertCanSee(p);
    const term = q.trim();
    if (term.length < 1) return { items: [], total: 0 };
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const where: Prisma.UserWhereInput = { ...ON_ROLL_STUDENT, name: { contains: likeLiteral(term), mode: "insensitive" } };
      const [items, total] = await Promise.all([
        tx.user.findMany({ where, orderBy: [{ name: "asc" }, { id: "asc" }], take: PICKER_LIMIT, select: { id: true, name: true } }),
        tx.user.count({ where }),
      ]);
      return { items, total };
    });
  }

  /**
   * One page of the school's discounts — the RECORD of what was given away,
   * so it is paged and counted in SQL, newest first, filterable by status and
   * by pupil name. `counts` is over the whole school, independent of the
   * filter, so the tabs never narrow with what is below them.
   */
  async list(
    p: Principal,
    opts: { status?: StudentDiscountStatusValue; q?: string; studentId?: string; page?: number },
  ): Promise<StudentDiscountPageDto> {
    this.assertCanSee(p);
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const where: Prisma.StudentDiscountWhereInput = {};
      if (opts.status) where.status = opts.status;
      if (opts.studentId) where.studentId = opts.studentId;
      const q = opts.q?.trim();
      const include = { session: { select: { name: true } }, term: { select: { name: true } }, category: { select: { name: true } } };
      const grouped = tx.studentDiscount.groupBy({ by: ["status"], _count: { _all: true } });
      let total: number;
      let rows: DiscountRow[];
      if (q) {
        // SEARCH BY NAME AS ONE JOIN, never as a list of ids. The pupil's name
        // lives on `user` (no Prisma relation, to keep User lean), and the first
        // version resolved every matching pupil EVER ENROLLED and sent them back
        // as `studentId IN (…)` — a list that grows with every year's leavers,
        // so a one-letter search at year ten shipped thousands of uuids twice
        // (the count and the page). The page and its total come from the same
        // predicate, in the database.
        const like = `%${likeLiteral(q)}%`;
        const cond = Prisma.sql`
          FROM "student_discount" d JOIN "user" u ON u.id = d."studentId"
          WHERE u.name ILIKE ${like}
            ${opts.status ? Prisma.sql`AND d.status = ${opts.status}::"StudentDiscountStatus"` : Prisma.empty}
            ${opts.studentId ? Prisma.sql`AND d."studentId" = ${opts.studentId}::uuid` : Prisma.empty}`;
        const [counted, ids] = await Promise.all([
          tx.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n ${cond}`,
          tx.$queryRaw<Array<{ id: string }>>`SELECT d.id ${cond} ORDER BY d."createdAt" DESC, d.id DESC LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`,
        ]);
        total = counted[0]?.n ?? 0;
        const byId = new Map(
          (await tx.studentDiscount.findMany({ where: { id: { in: ids.map((r) => r.id) } }, include })).map((r) => [r.id, r]),
        );
        rows = ids.map((r) => byId.get(r.id)).filter((r): r is DiscountRow => !!r);
      } else {
        [total, rows] = await Promise.all([
          tx.studentDiscount.count({ where }),
          tx.studentDiscount.findMany({
            where,
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            skip: (page - 1) * PAGE_SIZE,
            take: PAGE_SIZE,
            include,
          }),
        ]);
      }
      const groups = await grouped;
      const counts = Object.fromEntries(STUDENT_DISCOUNT_STATUSES.map((s) => [s, 0])) as Record<StudentDiscountStatusValue, number>;
      for (const g of groups) counts[g.status as StudentDiscountStatusValue] = g._count._all;
      return { items: await this.toDtos(tx, p, rows), total, page, pageSize: PAGE_SIZE, counts };
    });
  }

  // ---------------------------------------------------------------------------
  // Request → approve
  // ---------------------------------------------------------------------------

  async request(p: Principal, input: RequestDiscountInput): Promise<StudentDiscountDto> {
    this.assertCanSee(p);
    const problems = studentDiscountProblems(input);
    if (problems.length > 0) throw new BadRequestException(problems.join(" "));
    const { currency } = await this.region.forSchool(p.schoolId);

    const { id, summary } = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      // NEVER TRUST AN ID FROM THE BODY — check the KIND, not merely that it
      // exists: a discount is for a pupil ON ROLL here, nobody else.
      const pupil = await tx.user.findFirst({ where: { id: input.studentId, ...ON_ROLL_STUDENT }, select: { id: true, name: true } });
      if (!pupil) throw new BadRequestException("That is not a pupil on roll at this school");
      const session = await tx.academicSession.findFirst({ where: { id: input.sessionId }, select: { id: true, name: true } });
      if (!session) throw new BadRequestException("That session does not exist at this school");
      const term = input.termId
        ? await tx.term.findFirst({ where: { id: input.termId }, select: { id: true, name: true, sessionId: true } })
        : null;
      if (input.termId && (!term || term.sessionId !== session.id)) throw new BadRequestException("That term is not part of the chosen session");
      const category = input.categoryId
        ? await tx.feeCategory.findFirst({ where: { id: input.categoryId }, select: { id: true, name: true, active: true } })
        : null;
      if (input.categoryId && !category) throw new BadRequestException("That fee category does not exist at this school");
      if (category && !category.active) throw new BadRequestException(`"${category.name}" is an inactive category — nothing new is billed under it`);

      const evidence = await this.evidenceFor(tx, input, pupil.id);

      // A two-person rule with one person is a dead end, not a control.
      if (!(await hasSecondApprover(tx, FEES_PERMISSIONS.FEE_APPROVE, [p.userId]))) {
        throw new BadRequestException(noSecondApproverMessage("A standing discount", FEES_PERMISSIONS.FEE_APPROVE));
      }
      const dup = await tx.studentDiscount.findFirst({
        where: {
          studentId: pupil.id,
          discountType: input.discountType,
          sessionId: session.id,
          termId: input.termId ?? null,
          categoryId: input.categoryId ?? null,
          status: { in: ["PENDING_APPROVAL", "ACTIVE"] },
        },
        select: { status: true },
      });
      if (dup) {
        throw new ConflictException(
          `${pupil.name} already has this ${STUDENT_DISCOUNT_LABELS[input.discountType].toLowerCase()} for that period (${dup.status === "ACTIVE" ? "active" : "awaiting approval"}) — end it first to change its terms`,
        );
      }

      let row;
      try {
        row = await tx.studentDiscount.create({
          data: {
            schoolId: p.schoolId,
            studentId: pupil.id,
            discountType: input.discountType,
            amountMinor: input.amountMinor ?? null,
            percentBp: input.percentBp ?? null,
            maxAmountMinor: input.maxAmountMinor ?? null,
            currency,
            categoryId: input.categoryId ?? null,
            sessionId: session.id,
            termId: input.termId ?? null,
            reason: input.reason.trim(),
            evidence,
            requestedById: p.userId,
          },
          select: { id: true },
        });
      } catch (err) {
        // The index is what makes a race harmless; it answers like the check.
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          throw new ConflictException(`${pupil.name} already has this discount for that period — reload to see it`);
        }
        throw err;
      }
      const terms = describeDiscountTerms(input, (m) => formatMoney(m, currency));
      const period = term ? `${term.name}, ${session.name}` : `every term of ${session.name}`;
      const scope = category ? ` on ${category.name}` : "";
      const summary =
        `${STUDENT_DISCOUNT_LABELS[input.discountType]} for ${pupil.name}: ${terms}${scope}, ${period}. ` +
        `Reason: ${input.reason.trim()}.` +
        (evidence ? ` Checked: ${evidence}.` : "") +
        " Applies to bills generated from fee schedules after approval; bills already raised are not changed.";
      await this.log(tx, p, "fee.discount.request", row.id, {
        studentId: pupil.id,
        discountType: input.discountType,
        amountMinor: input.amountMinor ?? null,
        percentBp: input.percentBp ?? null,
        sessionId: session.id,
        termId: input.termId ?? null,
        categoryId: input.categoryId ?? null,
      });
      return { id: row.id, summary };
    });

    try {
      const req = (await this.workflow.createRequest(p, {
        type: "STUDENT_DISCOUNT_APPROVAL",
        title: `Approve ${summary.split(":")[0].toLowerCase()}`,
        payload: { discountId: id, summary },
        stages: [...STUDENT_DISCOUNT_APPROVAL_CHAIN],
      })) as { id: string };
      await this.workflow.submit(p, req.id);
      await this.db.runAsTenant(this.ctx(p), (tx) =>
        tx.studentDiscount.update({ where: { id }, data: { approvalRequestId: req.id } }),
      );
    } catch (err) {
      // Nothing could be raised: close it, saying why, rather than leave a
      // discount "awaiting approval" that no approver can see.
      await this.db.runAsTenant(this.ctx(p), async (tx) => {
        await tx.studentDiscount.updateMany({
          where: { id, status: "PENDING_APPROVAL" },
          data: { status: "WITHDRAWN", endedAt: new Date(), endedById: p.userId, endReason: "The approval request could not be raised" },
        });
        await this.log(tx, p, "fee.discount.withdraw", id, { reason: "approval request could not be raised" });
      });
      throw err;
    }
    return this.getOne(p, id);
  }

  /**
   * What a SIBLING or STAFF_CHILD request rests on, checked against the
   * school's own records — or a refusal naming the way out. Other types need
   * no check (null): a scholarship's grounds are the reason the approver reads.
   */
  private async evidenceFor(tx: TenantTx, input: RequestDiscountInput, studentId: string): Promise<string | null> {
    if (input.discountType !== "STAFF_CHILD" && input.staffUserId) {
      throw new BadRequestException("A staff member is named only on a staff-child discount");
    }
    if (input.discountType === "SIBLING") {
      const guardians = await tx.parentChild.findMany({ where: { studentId }, select: { parentId: true } });
      const siblings = guardians.length
        ? await tx.parentChild.findMany({
            where: { parentId: { in: guardians.map((g) => g.parentId) }, studentId: { not: studentId }, student: ON_ROLL_STUDENT },
            select: { parent: { select: { name: true } }, student: { select: { name: true } } },
            orderBy: [{ student: { name: "asc" } }, { id: "asc" }],
            take: 5,
          })
        : [];
      if (siblings.length === 0) {
        throw new BadRequestException(
          "No sibling found: no other pupil on roll shares a guardian with this pupil. Link the guardian to both children first (Classes → guardians), or request a general discount and say why.",
        );
      }
      const names = [...new Set(siblings.map((s) => s.student.name))];
      return `shares a guardian (${siblings[0].parent.name}) with ${names.join(", ")}`;
    }
    if (input.discountType === "STAFF_CHILD") {
      if (input.staffUserId) {
        const staff = await tx.user.findFirst({ where: { id: input.staffUserId, ...STAFF_MEMBER }, select: { name: true } });
        if (!staff) throw new BadRequestException("The person named is not a current member of staff at this school");
        const linked = await tx.parentChild.findFirst({ where: { studentId, parentId: input.staffUserId }, select: { id: true } });
        return linked
          ? `guardian ${staff.name} is a current member of staff`
          : `named by the requester as the child of ${staff.name}, a current member of staff — NOT linked as the pupil's guardian; confirm the relationship`;
      }
      const staffGuardian = await tx.parentChild.findFirst({
        where: { studentId, parent: STAFF_MEMBER },
        select: { parent: { select: { name: true } } },
      });
      if (!staffGuardian) {
        throw new BadRequestException(
          "No guardian of this pupil is a current member of staff. Name the staff member the discount is for, and the approver will confirm the relationship.",
        );
      }
      return `guardian ${staffGuardian.parent.name} is a current member of staff`;
    }
    return null;
  }

  /** The finalized hook — in the approval's own transaction. */
  private async onDecided(tx: TenantTx, req: FinalizedRequest): Promise<void> {
    const pl = req.payload as ApprovalPayload;
    const d = await tx.studentDiscount.findFirst({ where: { id: pl.discountId }, select: { id: true, status: true, approvalRequestId: true } });
    if (!d) throw new NotFoundException("The discount this request is about no longer exists");
    // A board veto of an ALREADY-APPROVED request records disapproval and
    // undoes nothing (the engine's rule for every reactor); ending the
    // discount is the school's explicit act.
    if (d.status !== "PENDING_APPROVAL" || d.approvalRequestId !== req.id) {
      if (req.state === "REJECTED") return;
      throw new ConflictException(
        "This discount is no longer awaiting this approval (it was withdrawn). Nothing was approved — request it again from Fees → Discounts if it is still wanted.",
      );
    }
    const reqRow = await tx.workflowRequest.findFirst({ where: { id: req.id }, select: { approvals: true } });
    const approvals = (reqRow?.approvals as Array<{ approverId: string }> | null) ?? [];
    const approverId = approvals.at(-1)?.approverId ?? null;
    const claimed = await tx.studentDiscount.updateMany({
      where: { id: d.id, status: "PENDING_APPROVAL" },
      data:
        req.state === "APPROVED"
          ? { status: "ACTIVE", approvedById: approverId, approvedAt: new Date() }
          : { status: "REJECTED", approvedById: approverId, endedAt: new Date() },
    });
    if (claimed.count === 0) throw new ConflictException("This discount changed while the decision was being recorded — nothing was decided");
    await this.audit.record(
      {
        actorId: approverId ?? req.initiatorId,
        action: req.state === "APPROVED" ? "fee.discount.approved" : "fee.discount.rejected",
        entity: "student_discount",
        entityId: d.id,
        schoolId: req.schoolId,
        metadata: { workflowRequestId: req.id },
      },
      tx,
    );
  }

  /** After the commit: the requester learns the outcome; on approval, so do
   *  the pupil's guardians — a discount is good news a family should not have
   *  to discover on a bill. Never fatal. */
  private async afterDecided(req: FinalizedRequest): Promise<void> {
    const pl = req.payload as ApprovalPayload;
    const ctx = { schoolId: req.schoolId, userId: req.initiatorId };
    try {
      await this.notifications.enqueue(ctx, {
        recipientId: req.initiatorId,
        type: "WORKFLOW_UPDATE",
        title: req.state === "APPROVED" ? "Discount approved" : "Discount not approved",
        body: req.state === "APPROVED"
          ? `${pl.summary.split(" Reason:")[0]} — it will be applied to bills generated from now on.`
          : `${pl.summary.split(" Reason:")[0]} — see the approver's comment under Approvals.`,
        data: { studentDiscountId: pl.discountId },
      });
      if (req.state !== "APPROVED") return;
      const d = await this.db.runAsTenantReadOnly(ctx, async (tx) => {
        const row = await tx.studentDiscount.findFirst({ where: { id: pl.discountId }, include: { session: { select: { name: true } }, term: { select: { name: true } } } });
        if (!row || row.status !== "ACTIVE") return null;
        const guardians = await tx.parentChild.findMany({ where: { studentId: row.studentId }, select: { parentId: true } });
        return { row, guardians };
      });
      if (!d) return;
      const terms = describeDiscountTerms(d.row, (m) => formatMoney(m, d.row.currency));
      const period = d.row.term ? `${d.row.term.name}, ${d.row.session.name}` : d.row.session.name;
      const msg = await pupilNoticeFor(
        this.db, ctx, d.row.studentId,
        `${STUDENT_DISCOUNT_LABELS[d.row.discountType]} agreed`,
        `The school has agreed a ${STUDENT_DISCOUNT_LABELS[d.row.discountType].toLowerCase()} of ${terms} for ${period}. It will show on each bill raised for that period.`,
      );
      // The REASON is not sent: it may name a hardship or a sponsor, and the
      // family were party to it anyway. The type and terms are what they need.
      await this.notifications.enqueueMany(
        ctx,
        d.guardians.map((g) => g.parentId),
        {
          type: "BILLING",
          ...msg,
          data: { studentId: d.row.studentId },
        },
      );
    } catch (err) {
      this.logger.warn(`discount decision notice failed for ${pl.discountId}: ${String(err)}`);
    }
  }

  // ---------------------------------------------------------------------------
  // The ways out
  // ---------------------------------------------------------------------------

  /**
   * Withdraw a request the approver SENT BACK for revision. A request still
   * awaiting a decision is not withdrawn here — the approver rejects it, which
   * is the engine's own way out and leaves nothing pending in anybody's queue.
   */
  async withdraw(p: Principal, id: string, reason: string): Promise<StudentDiscountDto> {
    this.assertCanSee(p);
    await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const d = await tx.studentDiscount.findFirst({ where: { id }, select: { status: true, approvalRequestId: true } });
      if (!d) throw new NotFoundException("Discount not found");
      const state = d.approvalRequestId
        ? (await tx.workflowRequest.findFirst({ where: { id: d.approvalRequestId }, select: { state: true } }))?.state
        : null;
      if (d.status !== "PENDING_APPROVAL" || state !== "REVISION_REQUESTED") {
        throw new BadRequestException(
          "Only a request the approver sent back can be withdrawn. One still awaiting a decision is decided under Approvals — ask the approver to reject it.",
        );
      }
      const done = await tx.studentDiscount.updateMany({
        where: { id, status: "PENDING_APPROVAL" },
        data: { status: "WITHDRAWN", endedAt: new Date(), endedById: p.userId, endReason: reason.trim() },
      });
      if (done.count === 0) throw new ConflictException("This discount was just decided — reload it");
      await this.log(tx, p, "fee.discount.withdraw", id, { reason: reason.trim() });
    });
    return this.getOne(p, id);
  }

  /** ACTIVE → ENDED: stops applying to bills generated from now on. Bills
   *  already raised keep their discount (correct one with a credit note). */
  async end(p: Principal, id: string, reason: string): Promise<StudentDiscountDto> {
    this.assertCanSee(p);
    await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const d = await tx.studentDiscount.findFirst({ where: { id }, select: { status: true } });
      if (!d) throw new NotFoundException("Discount not found");
      if (d.status !== "ACTIVE") throw new BadRequestException("Only an active discount can be ended");
      const done = await tx.studentDiscount.updateMany({
        where: { id, status: "ACTIVE" },
        data: { status: "ENDED", endedAt: new Date(), endedById: p.userId, endReason: reason.trim() },
      });
      if (done.count === 0) throw new ConflictException("This discount was just ended by someone else");
      await this.log(tx, p, "fee.discount.end", id, { reason: reason.trim() });
    });
    return this.getOne(p, id);
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private async getOne(p: Principal, id: string): Promise<StudentDiscountDto> {
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const row = await tx.studentDiscount.findFirst({
        where: { id },
        include: { session: { select: { name: true } }, term: { select: { name: true } }, category: { select: { name: true } } },
      });
      if (!row) throw new NotFoundException("Discount not found");
      return (await this.toDtos(tx, p, [row]))[0];
    });
  }

  /** Names, approval states and applied counts for a PAGE, in one query each. */
  private async toDtos(tx: TenantTx, p: Principal, rows: DiscountRow[]): Promise<StudentDiscountDto[]> {
    if (rows.length === 0) return [];
    const userIds = [...new Set(rows.flatMap((r) => [r.studentId, r.requestedById, r.approvedById, r.endedById]).filter((x): x is string => !!x))];
    const requestIds = rows.map((r) => r.approvalRequestId).filter((x): x is string => !!x);
    const [users, requests, applied] = await Promise.all([
      tx.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }),
      requestIds.length ? tx.workflowRequest.findMany({ where: { id: { in: requestIds } }, select: { id: true, state: true } }) : [],
      tx.invoiceLineItem.groupBy({
        by: ["studentDiscountId"],
        where: { studentDiscountId: { in: rows.map((r) => r.id) }, invoice: { status: { not: "CANCELLED" } } },
        _count: { _all: true },
      }),
    ]);
    const name = new Map(users.map((u) => [u.id, u.name]));
    const state = new Map(requests.map((r) => [r.id, r.state as string]));
    const count = new Map(applied.map((a) => [a.studentDiscountId as string, a._count._all]));
    const manage = this.canManage(p);
    return rows.map((r) => {
      const approvalState = r.approvalRequestId ? (state.get(r.approvalRequestId) ?? null) : null;
      return {
        id: r.id,
        studentId: r.studentId,
        studentName: name.get(r.studentId) ?? "Pupil",
        discountType: r.discountType,
        amountMinor: r.amountMinor,
        percentBp: r.percentBp,
        maxAmountMinor: r.maxAmountMinor,
        currency: r.currency,
        categoryId: r.categoryId,
        categoryName: r.category?.name ?? null,
        sessionId: r.sessionId,
        sessionName: r.session.name,
        termId: r.termId,
        termName: r.term?.name ?? null,
        reason: r.reason,
        evidence: r.evidence,
        status: r.status,
        requestedById: r.requestedById,
        requestedByName: name.get(r.requestedById) ?? null,
        approvalRequestId: r.approvalRequestId,
        approvalState: r.status === "PENDING_APPROVAL" ? approvalState : null,
        approvedByName: r.approvedById ? (name.get(r.approvedById) ?? null) : null,
        approvedAt: r.approvedAt,
        endedAt: r.endedAt,
        endedByName: r.endedById ? (name.get(r.endedById) ?? null) : null,
        endReason: r.endReason,
        appliedCount: count.get(r.id) ?? 0,
        createdAt: r.createdAt,
        can: {
          withdraw: manage && r.status === "PENDING_APPROVAL" && approvalState === "REVISION_REQUESTED",
          end: manage && r.status === "ACTIVE",
        },
      };
    });
  }

  private async log(tx: TenantTx, p: Principal, action: string, entityId: string, metadata?: Record<string, unknown>) {
    await this.audit.record({ actorId: p.userId, action, entity: "student_discount", entityId, schoolId: p.schoolId, metadata }, tx);
  }
}
