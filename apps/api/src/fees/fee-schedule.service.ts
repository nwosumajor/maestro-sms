// =============================================================================
// FeeScheduleService — schedules that GENERATE invoices (finance stage 2)
// =============================================================================
// Plan: docs/plans/INVOICE-PAYMENT-EXTENSION.md §4.2, §5.1, §6.1.
//
//   categories → a DRAFT schedule (session/term, due date, items, rules)
//     → preview (what publishing would do, from live records)
//     → submit: a FEE_SCHEDULE_APPROVAL request a DIFFERENT fee approver decides
//     → APPROVED → publish → a generation run bills every eligible pupil
//
// Rules a change is taken against:
//   - EDITABLE ONLY AS A DRAFT, and RLS (116) says so too for items and rules.
//     A published schedule is superseded by version + 1, never edited.
//   - THE APPROVER APPROVES WHAT THEY SAW. The request payload carries a hash
//     of the schedule's content at submission; the finalized hook recomputes
//     it and refuses an approval of anything else (the approval rolls back).
//   - NO DUPLICATE BILLS: at most one live invoice per (lineage, pupil) is a
//     DATABASE constraint (migration 20270602000000). The service checks first
//     so it can REPORT the skip; the index is what makes a race harmless.
//   - RESTARTABLE GENERATION: each chunk commits on its own; a re-run skips
//     whoever is already billed. A run never claims more than it wrote.
//   - STANDING DISCOUNTS (stage 3) are priced here, by `discountsForBill`, from
//     the pupil's ACTIVE discounts for the bill's period — in the plan, so the
//     preview, the approver's summary and the bills cannot disagree. Each one
//     becomes its own NEGATIVE line (source ADJUSTMENT, linked to the discount).
//   - Finance read scope sees schedules; anyone else gets 404 (a parent holds
//     `fee.read` for their own bills, not for the school's price list).
// =============================================================================

import { applyCreditToInvoiceInTx, pupilsWithCredit } from "./credit-apply";
import { billFacts, defaultBillFmt, familyMessage, type BillFacts } from "./bill-facts";
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@sms/db";
import {
  DOCUMENT_PREFIX_PATTERN,
  FEE_SCHEDULE_APPROVAL_CHAIN,
  FEES_PERMISSIONS,
  FEE_SOURCES,
  STUDENT_DISCOUNT_LABELS,
  canTransitionFeeSchedule,
  chargesForPupil,
  discountCoversPeriod,
  discountsForBill,
  eligibilityRuleShapeProblem,
  feeScheduleProblems,
  formatMoney,
  inFinanceReadScope,
  sumMinor,
  type DocumentNumberingDto,
  type FeeCategoryDto,
  type FeeEligibilityKindValue,
  type FeeGenerationRunDto,
  type FeeScheduleDetailDto,
  type FeeScheduleOptionsDto,
  type FeeSchedulePageDto,
  type FeeSchedulePreviewDto,
  type FeeScheduleStatusValue,
  type FeeScheduleSummaryDto,
  type PupilFeeFacts,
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
import { peekInvoiceNumber, reserveInvoiceNumbers } from "./invoice-number";
import { invoiceStatusForNet, netPaidByInvoice } from "./net-paid";

const PAGE_SIZE = 25;
/** Pupils written per transaction. Each pupil is an invoice, its lines and an
 *  audit row; 150 keeps a chunk well inside the 5-second interactive cap. */
const GENERATION_CHUNK = 150;
/** A RUNNING run with no heartbeat for this long died with its process. */
const STALE_RUN_MS = 10 * 60_000;
/** Each run keeps at most this many named skips/failures; counts stay exact. */
const DETAIL_CAP = 500;
/** Pupils named in a preview — a sample, not the list. */
const PREVIEW_SAMPLE = 25;

type RunDetail = { studentId: string; name: string; reason: string };

type ApprovalPayload = { scheduleId: string; contentHash: string; summary: string };

export interface CreateScheduleInput {
  name: string;
  description?: string | null;
  sessionId: string;
  termId?: string | null;
  dueDate: string;
  currency?: string;
}
export interface ItemInput {
  categoryId: string;
  name: string;
  amountMinor: number;
  mandatory?: boolean;
  refundable?: boolean;
  allocationPriority?: number;
  sortOrder?: number;
}
export interface RuleInput {
  scheduleItemId?: string | null;
  kind: FeeEligibilityKindValue;
  value?: string | null;
}

type LoadedSchedule = Prisma.FeeScheduleGetPayload<{
  include: { items: { include: { category: true } }; rules: true; session: true; term: true };
}>;

@Injectable()
export class FeeScheduleService {
  private readonly logger = new Logger("FeeSchedule");

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly workflow: WorkflowService,
    hooks: WorkflowHooksService,
    private readonly notifications: NotificationService,
    private readonly region: SchoolRegionService,
  ) {
    // Finalised IN the approval's transaction: if the schedule moved on since it
    // was submitted, the approval itself rolls back and the approver is told why.
    hooks.onFinalized(async (tx, req) => {
      if (req.type !== "FEE_SCHEDULE_APPROVAL") return;
      await this.onDecided(tx, req);
    });
    hooks.onCommitted(async (req) => {
      if (req.type !== "FEE_SCHEDULE_APPROVAL") return;
      const pl = req.payload as ApprovalPayload;
      await this.tellWriters(
        { schoolId: req.schoolId, userId: req.initiatorId },
        req.state === "APPROVED" ? "Fee schedule approved — ready to publish" : "Fee schedule sent back",
        req.state === "APPROVED"
          ? `${pl.summary} It can now be published from Fees → Schedules.`
          : `${pl.summary} It is a draft again — see the approver's comment under Approvals.`,
        pl.scheduleId,
      );
    });
  }

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  /** SIGHT of the school's schedules: the finance read scope. 404 for anyone
   *  else, including a parent holding `fee.read` for their own child's bills. */
  private assertCanSee(p: Principal): void {
    if (!inFinanceReadScope(p.roles)) throw new NotFoundException("Not found");
  }
  private canWrite(p: Principal): boolean {
    return p.permissions.includes(FEES_PERMISSIONS.FEE_SCHEDULE_WRITE);
  }

  // ---------------------------------------------------------------------------
  // Categories
  // ---------------------------------------------------------------------------

  async listCategories(p: Principal): Promise<FeeCategoryDto[]> {
    this.assertCanSee(p);
    return this.db.runAsTenantReadOnly(this.ctx(p), (tx) =>
      tx.feeCategory.findMany({
        orderBy: [{ active: "desc" }, { name: "asc" }],
        select: { id: true, code: true, name: true, active: true },
      }),
    );
  }

  async createCategory(p: Principal, input: { code: string; name: string }): Promise<FeeCategoryDto> {
    const code = input.code.trim().toUpperCase();
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const clash = await tx.feeCategory.findFirst({ where: { code }, select: { id: true } });
      if (clash) throw new ConflictException(`A category with code ${code} already exists`);
      const row = await tx.feeCategory.create({
        data: { schoolId: p.schoolId, code, name: input.name.trim() },
        select: { id: true, code: true, name: true, active: true },
      });
      await this.log(tx, p, "fee.category.create", "fee_category", row.id, { code });
      return row;
    });
  }

  async updateCategory(p: Principal, id: string, input: { name?: string; active?: boolean }): Promise<FeeCategoryDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const existing = await tx.feeCategory.findFirst({ where: { id }, select: { id: true } });
      if (!existing) throw new NotFoundException("Category not found");
      const row = await tx.feeCategory.update({
        where: { id },
        data: { name: input.name?.trim(), active: input.active },
        select: { id: true, code: true, name: true, active: true },
      });
      await this.log(tx, p, "fee.category.update", "fee_category", id, { ...input });
      return row;
    });
  }

  /** The editor's pickers, in one finance-scoped read (see the DTO for why). */
  async editorOptions(p: Principal): Promise<FeeScheduleOptionsDto> {
    this.assertCanSee(p);
    const { currency } = await this.region.forSchool(p.schoolId);
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const [sessions, classes, routes, pupils, categories] = await Promise.all([
        tx.academicSession.findMany({
          orderBy: [{ startDate: { sort: "desc", nulls: "last" } }, { name: "desc" }],
          select: {
            id: true,
            name: true,
            isCurrent: true,
            startDate: true,
            terms: { orderBy: { sequence: "asc" }, select: { id: true, name: true, isCurrent: true } },
          },
        }),
        tx.class.findMany({ orderBy: [{ level: { sort: "asc", nulls: "last" } }, { name: "asc" }], select: { id: true, name: true, level: true, stream: true } }),
        tx.transportRoute.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } }),
        tx.user.findMany({ where: ON_ROLL_STUDENT, orderBy: [{ name: "asc" }, { id: "asc" }], select: { id: true, name: true } }),
        tx.feeCategory.findMany({ where: { active: true }, orderBy: { name: "asc" }, select: { id: true, code: true, name: true, active: true } }),
      ]);
      return { sessions, classes, routes, pupils, categories, currency };
    });
  }

  // ---------------------------------------------------------------------------
  // Numbering (decision D5)
  // ---------------------------------------------------------------------------

  async getNumbering(p: Principal): Promise<DocumentNumberingDto> {
    this.assertCanSee(p);
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const { prefix, next } = await peekInvoiceNumber(tx, p.schoolId);
      return { kind: "INVOICE", prefix, nextNumber: next };
    });
  }

  /** Change the prefix printed on NEW invoices. Existing numbers never change,
   *  and the count carries on — so a prefix change cannot reuse a number. */
  async setNumberingPrefix(p: Principal, prefix: string): Promise<DocumentNumberingDto> {
    const want = prefix.trim().toUpperCase();
    if (!DOCUMENT_PREFIX_PATTERN.test(want)) {
      throw new BadRequestException("A prefix is 1–8 capital letters or digits, starting with a letter (e.g. INV, SAC)");
    }
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const before = await peekInvoiceNumber(tx, p.schoolId);
      const year = Number(before.next.split("-").at(-2));
      await tx.documentSequence.upsert({
        where: { schoolId_kind: { schoolId: p.schoolId, kind: "INVOICE" } },
        create: { schoolId: p.schoolId, kind: "INVOICE", prefix: want, year, nextValue: 1 },
        update: { prefix: want },
      });
      await this.log(tx, p, "fee.numbering.prefix", "document_sequence", p.schoolId, { from: before.prefix, to: want });
      const { next } = await peekInvoiceNumber(tx, p.schoolId);
      return { kind: "INVOICE", prefix: want, nextNumber: next };
    });
  }

  // ---------------------------------------------------------------------------
  // Schedules — read
  // ---------------------------------------------------------------------------

  async listSchedules(
    p: Principal,
    filter: { status?: FeeScheduleStatusValue; sessionId?: string; page?: number },
  ): Promise<FeeSchedulePageDto> {
    this.assertCanSee(p);
    const page = filter.page ?? 1;
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const where: Prisma.FeeScheduleWhereInput = {
        ...(filter.status ? { status: filter.status } : {}),
        ...(filter.sessionId ? { sessionId: filter.sessionId } : {}),
      };
      const [total, rows] = await Promise.all([
        tx.feeSchedule.count({ where }),
        tx.feeSchedule.findMany({
          where,
          // A TOTAL order: offset paging on updatedAt alone repeats and drops rows.
          orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
          skip: (page - 1) * PAGE_SIZE,
          take: PAGE_SIZE,
          include: { session: { select: { name: true } }, term: { select: { name: true } }, _count: { select: { items: true } } },
        }),
      ]);
      const counts = await this.liveInvoiceCounts(tx, rows.map((r) => r.id));
      return {
        items: rows.map((r) => this.toSummary(r, r._count.items, counts.get(r.id) ?? 0)),
        total,
        page,
        pageSize: PAGE_SIZE,
      };
    });
  }

  async getSchedule(p: Principal, id: string): Promise<FeeScheduleDetailDto> {
    this.assertCanSee(p);
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const s = await this.load(tx, id);
      const [counts, runs, successor, request, names] = await Promise.all([
        this.liveInvoiceCounts(tx, [s.id]),
        tx.feeGenerationRun.findMany({ where: { scheduleId: s.id }, orderBy: [{ startedAt: "desc" }, { id: "desc" }], take: 20 }),
        tx.feeSchedule.findFirst({ where: { supersedesId: s.id }, select: { id: true } }),
        s.approvalRequestId
          ? tx.workflowRequest.findFirst({ where: { id: s.approvalRequestId }, select: { state: true } })
          : Promise.resolve(null),
        this.namesOf(tx, [s.createdById, s.approvedById, s.publishedById]),
      ]);
      const runNames = await this.namesOf(tx, runs.map((r) => r.startedById));
      const valueLabels = await this.ruleValueLabels(tx, s.rules);
      const problems = this.problemsOf(s);
      const write = this.canWrite(p);
      const inFlight = await this.inFlightVersion(tx, s.lineageId, s.id);
      return {
        ...this.toSummary(s, s.items.length, counts.get(s.id) ?? 0),
        description: s.description,
        lineageId: s.lineageId,
        supersedesId: s.supersedesId,
        supersededById: successor?.id ?? null,
        createdById: s.createdById,
        createdByName: names.get(s.createdById) ?? null,
        submittedAt: s.submittedAt,
        approvedAt: s.approvedAt,
        approvedByName: s.approvedById ? (names.get(s.approvedById) ?? null) : null,
        publishedAt: s.publishedAt,
        publishedByName: s.publishedById ? (names.get(s.publishedById) ?? null) : null,
        archivedAt: s.archivedAt,
        approvalRequestId: s.approvalRequestId,
        approvalState: request?.state ?? null,
        items: [...s.items]
          .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.getTime() - b.createdAt.getTime())
          .map((i) => ({
            id: i.id,
            categoryId: i.categoryId,
            categoryName: i.category.name,
            name: i.name,
            amountMinor: i.amountMinor,
            mandatory: i.mandatory,
            refundable: i.refundable,
            allocationPriority: i.allocationPriority,
            sortOrder: i.sortOrder,
          })),
        rules: s.rules.map((r) => ({
          id: r.id,
          scheduleItemId: r.scheduleItemId,
          kind: r.kind,
          value: r.value,
          valueLabel: valueLabels.get(r.id) ?? null,
        })),
        runs: runs.map((r) => this.toRunDto(r, runNames)),
        problems,
        can: {
          edit: write && s.status === "DRAFT",
          submit: write && s.status === "DRAFT" && problems.length === 0,
          takeBack: write && s.status === "UNDER_REVIEW" && request?.state === "REVISION_REQUESTED",
          reopen: write && s.status === "APPROVED",
          publish: write && s.status === "APPROVED",
          generate: write && s.status === "PUBLISHED",
          newVersion: write && s.status === "PUBLISHED" && !inFlight,
        },
      };
    });
  }

  /** A run as the screen shows it — returned by publish/generate; the schedule
   *  detail embeds the recent ones, so there is no separate route. */
  private async loadRun(p: Principal, runId: string): Promise<FeeGenerationRunDto> {
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const run = await tx.feeGenerationRun.findFirst({ where: { id: runId } });
      if (!run) throw new NotFoundException("Generation run not found");
      return this.toRunDto(run, await this.namesOf(tx, [run.startedById]));
    });
  }

  // ---------------------------------------------------------------------------
  // Schedules — write (DRAFT only)
  // ---------------------------------------------------------------------------

  async createSchedule(p: Principal, input: CreateScheduleInput): Promise<FeeScheduleDetailDto> {
    const id = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      await this.assertPeriod(tx, input.sessionId, input.termId ?? null);
      const currency = (input.currency ?? (await this.region.forSchool(p.schoolId)).currency).toUpperCase();
      const name = input.name.trim();
      if (await tx.feeSchedule.findFirst({ where: { name, version: 1 }, select: { id: true } })) {
        throw new ConflictException(`A schedule called "${name}" already exists — open it, or publish a new version of it`);
      }
      const newId = randomUUID();
      await tx.feeSchedule.create({
        data: {
          id: newId,
          lineageId: newId,
          schoolId: p.schoolId,
          name,
          description: input.description?.trim() || null,
          sessionId: input.sessionId,
          termId: input.termId ?? null,
          currency,
          dueDate: new Date(input.dueDate),
          createdById: p.userId,
        },
      });
      await this.log(tx, p, "fee.schedule.create", "fee_schedule", newId, { name, currency });
      return newId;
    });
    return this.getSchedule(p, id);
  }

  async updateSchedule(p: Principal, id: string, input: Partial<CreateScheduleInput>): Promise<FeeScheduleDetailDto> {
    await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const s = await this.loadDraft(tx, id);
      const sessionId = input.sessionId ?? s.sessionId;
      const termId = input.termId === undefined ? s.termId : input.termId;
      if (input.sessionId !== undefined || input.termId !== undefined) await this.assertPeriod(tx, sessionId, termId);
      await tx.feeSchedule.update({
        where: { id },
        data: {
          name: input.name?.trim(),
          description: input.description === undefined ? undefined : input.description?.trim() || null,
          sessionId,
          termId,
          dueDate: input.dueDate ? new Date(input.dueDate) : undefined,
          currency: input.currency?.toUpperCase(),
        },
      });
      await this.log(tx, p, "fee.schedule.update", "fee_schedule", id, { fields: Object.keys(input) });
    });
    return this.getSchedule(p, id);
  }

  async addItem(p: Principal, scheduleId: string, input: ItemInput): Promise<FeeScheduleDetailDto> {
    await this.db.runAsTenant(this.ctx(p), async (tx) => {
      await this.loadDraft(tx, scheduleId);
      await this.assertCategory(tx, input.categoryId);
      const item = await tx.feeScheduleItem.create({
        data: {
          schoolId: p.schoolId,
          scheduleId,
          categoryId: input.categoryId,
          name: input.name.trim(),
          amountMinor: input.amountMinor,
          mandatory: input.mandatory ?? true,
          refundable: input.refundable ?? true,
          allocationPriority: input.allocationPriority ?? 100,
          sortOrder: input.sortOrder ?? 0,
        },
      });
      await this.log(tx, p, "fee.schedule.item.add", "fee_schedule", scheduleId, { itemId: item.id, amountMinor: item.amountMinor });
    });
    return this.getSchedule(p, scheduleId);
  }

  async updateItem(p: Principal, scheduleId: string, itemId: string, input: Partial<ItemInput>): Promise<FeeScheduleDetailDto> {
    await this.db.runAsTenant(this.ctx(p), async (tx) => {
      await this.loadDraft(tx, scheduleId);
      const item = await tx.feeScheduleItem.findFirst({ where: { id: itemId, scheduleId }, select: { id: true } });
      if (!item) throw new NotFoundException("Item not found");
      if (input.categoryId) await this.assertCategory(tx, input.categoryId);
      await tx.feeScheduleItem.update({
        where: { id: itemId },
        data: {
          categoryId: input.categoryId,
          name: input.name?.trim(),
          amountMinor: input.amountMinor,
          mandatory: input.mandatory,
          refundable: input.refundable,
          allocationPriority: input.allocationPriority,
          sortOrder: input.sortOrder,
        },
      });
      await this.log(tx, p, "fee.schedule.item.update", "fee_schedule", scheduleId, { itemId, fields: Object.keys(input) });
    });
    return this.getSchedule(p, scheduleId);
  }

  async removeItem(p: Principal, scheduleId: string, itemId: string): Promise<FeeScheduleDetailDto> {
    await this.db.runAsTenant(this.ctx(p), async (tx) => {
      await this.loadDraft(tx, scheduleId);
      const item = await tx.feeScheduleItem.findFirst({ where: { id: itemId, scheduleId }, select: { id: true } });
      if (!item) throw new NotFoundException("Item not found");
      // Its rules go with it — they narrow an item that no longer exists.
      await tx.feeEligibilityRule.deleteMany({ where: { scheduleItemId: itemId } });
      await tx.feeScheduleItem.delete({ where: { id: itemId } });
      await this.log(tx, p, "fee.schedule.item.remove", "fee_schedule", scheduleId, { itemId });
    });
    return this.getSchedule(p, scheduleId);
  }

  async addRule(p: Principal, scheduleId: string, input: RuleInput): Promise<FeeScheduleDetailDto> {
    const value = input.value?.trim() || null;
    const shape = eligibilityRuleShapeProblem(input.kind, value);
    if (shape) throw new BadRequestException(shape);
    await this.db.runAsTenant(this.ctx(p), async (tx) => {
      await this.loadDraft(tx, scheduleId);
      if (input.scheduleItemId) {
        const item = await tx.feeScheduleItem.findFirst({ where: { id: input.scheduleItemId, scheduleId }, select: { id: true } });
        if (!item) throw new NotFoundException("Item not found");
      }
      await this.assertRuleTarget(tx, input.kind, value);
      const rule = await tx.feeEligibilityRule.create({
        data: { schoolId: p.schoolId, scheduleId, scheduleItemId: input.scheduleItemId ?? null, kind: input.kind, value },
      });
      await this.log(tx, p, "fee.schedule.rule.add", "fee_schedule", scheduleId, { ruleId: rule.id, kind: input.kind, value });
    });
    return this.getSchedule(p, scheduleId);
  }

  async removeRule(p: Principal, scheduleId: string, ruleId: string): Promise<FeeScheduleDetailDto> {
    await this.db.runAsTenant(this.ctx(p), async (tx) => {
      await this.loadDraft(tx, scheduleId);
      const rule = await tx.feeEligibilityRule.findFirst({ where: { id: ruleId, scheduleId }, select: { id: true } });
      if (!rule) throw new NotFoundException("Rule not found");
      await tx.feeEligibilityRule.delete({ where: { id: ruleId } });
      await this.log(tx, p, "fee.schedule.rule.remove", "fee_schedule", scheduleId, { ruleId });
    });
    return this.getSchedule(p, scheduleId);
  }

  /**
   * A NEW VERSION of a published schedule: a DRAFT copy (items and rules
   * duplicated, version + 1, same lineage). Publishing it archives this one.
   * One version in flight at a time, or two drafts would race to replace it.
   */
  async newVersion(p: Principal, id: string): Promise<FeeScheduleDetailDto> {
    const newId = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const s = await this.load(tx, id);
      if (s.status !== "PUBLISHED") throw new BadRequestException("Only the PUBLISHED version of a schedule can be revised");
      const inFlight = await this.inFlightVersion(tx, s.lineageId, s.id);
      if (inFlight) {
        throw new ConflictException(`Version ${inFlight.version} of this schedule is already being prepared (${inFlight.status}) — finish or reopen that one`);
      }
      const latest = await tx.feeSchedule.findFirst({ where: { lineageId: s.lineageId }, orderBy: { version: "desc" }, select: { version: true } });
      const vId = randomUUID();
      await tx.feeSchedule.create({
        data: {
          id: vId,
          schoolId: p.schoolId,
          name: s.name,
          description: s.description,
          sessionId: s.sessionId,
          termId: s.termId,
          currency: s.currency,
          dueDate: s.dueDate,
          version: (latest?.version ?? s.version) + 1,
          lineageId: s.lineageId,
          supersedesId: s.id,
          createdById: p.userId,
        },
      });
      const itemMap = new Map<string, string>();
      for (const it of s.items) {
        const nid = randomUUID();
        itemMap.set(it.id, nid);
        await tx.feeScheduleItem.create({
          data: {
            id: nid,
            schoolId: p.schoolId,
            scheduleId: vId,
            categoryId: it.categoryId,
            name: it.name,
            amountMinor: it.amountMinor,
            mandatory: it.mandatory,
            refundable: it.refundable,
            allocationPriority: it.allocationPriority,
            sortOrder: it.sortOrder,
          },
        });
      }
      if (s.rules.length > 0) {
        await tx.feeEligibilityRule.createMany({
          data: s.rules.map((r) => ({
            schoolId: p.schoolId,
            scheduleId: vId,
            scheduleItemId: r.scheduleItemId ? (itemMap.get(r.scheduleItemId) ?? null) : null,
            kind: r.kind,
            value: r.value,
          })),
        });
      }
      await this.log(tx, p, "fee.schedule.version", "fee_schedule", vId, { supersedesId: s.id, lineageId: s.lineageId });
      return vId;
    });
    return this.getSchedule(p, newId);
  }

  // ---------------------------------------------------------------------------
  // Preview
  // ---------------------------------------------------------------------------

  async preview(p: Principal, id: string): Promise<FeeSchedulePreviewDto> {
    this.assertCanSee(p);
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const s = await this.load(tx, id);
      const plan = await this.plan(tx, s);
      const byItem = new Map(s.items.map((i) => [i.id, { itemId: i.id, name: i.name, pupils: 0, totalMinor: 0 }]));
      for (const b of plan.toBill) {
        for (const it of b.items) {
          const e = byItem.get(it.id)!;
          e.pupils += 1;
          e.totalMinor += it.amountMinor;
        }
      }
      return {
        scheduleId: s.id,
        currency: s.currency,
        onRoll: plan.onRoll,
        inScope: plan.inScope,
        toBill: plan.toBill.length,
        alreadyBilled: plan.alreadyBilled.length,
        previouslyCancelled: plan.previouslyCancelled.length,
        nothingApplies: plan.nothingApplies.length,
        totalMinor: plan.totalMinor,
        grossMinor: plan.grossMinor,
        discountMinor: plan.discountMinor,
        discountedPupils: plan.toBill.filter((b) => b.discountMinor > 0).length,
        discountNotes: plan.discountNotes,
        perItem: [...byItem.values()],
        sample: plan.toBill.slice(0, PREVIEW_SAMPLE).map((b) => ({
          studentId: b.studentId,
          name: b.name,
          className: b.className,
          totalMinor: b.totalMinor,
          discountMinor: b.discountMinor,
          itemIds: b.items.map((i) => i.id),
        })),
        problems: this.problemsOf(s),
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Approval
  // ---------------------------------------------------------------------------

  /** DRAFT → UNDER_REVIEW, raising the approval request a DIFFERENT fee
   *  approver decides. Refused while the schedule has problems. */
  async submit(p: Principal, id: string): Promise<FeeScheduleDetailDto> {
    const { summary, contentHash, priorRequest } = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const s = await this.loadDraft(tx, id);
      const problems = this.problemsOf(s);
      if (problems.length > 0) throw new BadRequestException(`Fix these first: ${problems.join(" ")}`);
      if (!(await hasSecondApprover(tx, FEES_PERMISSIONS.FEE_APPROVE, [p.userId]))) {
        throw new BadRequestException(noSecondApproverMessage("A fee schedule", FEES_PERMISSIONS.FEE_APPROVE));
      }
      const plan = await this.plan(tx, s);
      const total = plan.totalMinor;
      const period = s.term ? `${s.term.name}, ${s.session.name}` : s.session.name;
      const summary =
        `Fee schedule "${s.name}" v${s.version} for ${period}: ${s.items.length} item(s), ` +
        `${plan.toBill.length} pupil(s) would be billed ${formatMoney(total, s.currency)} in total` +
        (plan.discountMinor > 0
          ? ` (${formatMoney(plan.grossMinor, s.currency)} before ${formatMoney(plan.discountMinor, s.currency)} of approved standing discounts)`
          : "") +
        `, due ${s.dueDate.toISOString().slice(0, 10)}.`;
      // Claimed, so two people pressing Submit cannot raise two requests.
      if (!(await this.move(tx, id, "DRAFT", "UNDER_REVIEW", { submittedAt: new Date() }))) throw new ConflictException("This schedule was just submitted by someone else — reload it");
      const prior = s.approvalRequestId
        ? await tx.workflowRequest.findFirst({ where: { id: s.approvalRequestId }, select: { id: true, state: true, initiatorId: true } })
        : null;
      return { summary, contentHash: this.contentHash(s), priorRequest: prior };
    });

    try {
      let requestId: string;
      // A request SENT BACK for revision is resubmitted rather than duplicated
      // — when the caller is the one who raised it (only the initiator may).
      if (priorRequest && priorRequest.state === "REVISION_REQUESTED" && priorRequest.initiatorId === p.userId) {
        await this.db.runAsTenant(this.ctx(p), (tx) =>
          tx.workflowRequest.update({
            where: { id: priorRequest.id },
            data: { payload: { scheduleId: id, contentHash, summary } as unknown as Prisma.InputJsonValue },
          }),
        );
        await this.workflow.submit(p, priorRequest.id, "Revised and resubmitted from the schedule page");
        requestId = priorRequest.id;
      } else {
        const req = (await this.workflow.createRequest(p, {
          type: "FEE_SCHEDULE_APPROVAL",
          title: `Approve fee schedule: ${summary.split(":")[0].replace(/^Fee schedule /, "")}`,
          payload: { scheduleId: id, contentHash, summary },
          stages: [...FEE_SCHEDULE_APPROVAL_CHAIN],
        })) as { id: string };
        await this.workflow.submit(p, req.id);
        requestId = req.id;
      }
      await this.db.runAsTenant(this.ctx(p), async (tx) => {
        await tx.feeSchedule.update({ where: { id }, data: { approvalRequestId: requestId } });
        await this.log(tx, p, "fee.schedule.submit", "fee_schedule", id, { workflowRequestId: requestId, contentHash });
      });
    } catch (err) {
      // Nothing was raised: put it back so it can be fixed and submitted again,
      // rather than leaving a schedule "awaiting approval" that nobody can see.
      await this.db.runAsTenant(this.ctx(p), (tx) =>
        this.move(tx, id, "UNDER_REVIEW", "DRAFT", { submittedAt: null }),
      );
      throw err;
    }
    return this.getSchedule(p, id);
  }

  /** The finalized hook — in the approval's own transaction. */
  private async onDecided(tx: TenantTx, req: FinalizedRequest): Promise<void> {
    const pl = req.payload as ApprovalPayload;
    const s = await tx.feeSchedule.findFirst({
      where: { id: pl.scheduleId },
      include: { items: { include: { category: true } }, rules: true, session: true, term: true },
    });
    if (!s) throw new NotFoundException("The fee schedule this request is about no longer exists");
    if (req.state === "REJECTED") {
      if (s.approvalRequestId === req.id) await this.move(tx, s.id, "UNDER_REVIEW", "DRAFT", { submittedAt: null });
      await this.audit.record(
        { actorId: req.initiatorId, action: "fee.schedule.rejected", entity: "fee_schedule", entityId: s.id, schoolId: req.schoolId, metadata: { workflowRequestId: req.id } },
        tx,
      );
      return;
    }
    // APPROVED — but only what was submitted. A schedule edited after it was
    // sent back (it is a DRAFT again) or changed in any way is not what this
    // approver looked at; refusing rolls the approval back with this message.
    if (s.status !== "UNDER_REVIEW" || s.approvalRequestId !== req.id) {
      throw new ConflictException(
        "This fee schedule has changed since it was submitted (it is no longer awaiting this approval). Nothing was approved — it must be resubmitted from Fees → Schedules.",
      );
    }
    if (this.contentHash(s) !== pl.contentHash) {
      throw new ConflictException("This fee schedule's charges changed after it was submitted. Nothing was approved — it must be resubmitted.");
    }
    const reqRow = await tx.workflowRequest.findFirst({ where: { id: req.id }, select: { approvals: true } });
    const approvals = (reqRow?.approvals as Array<{ approverId: string }> | null) ?? [];
    const approverId = approvals.at(-1)?.approverId ?? null;
    if (!(await this.move(tx, s.id, "UNDER_REVIEW", "APPROVED", { approvedAt: new Date(), approvedById: approverId }))) {
      throw new ConflictException("This fee schedule was changed while the approval was being recorded — nothing was approved");
    }
    await this.audit.record(
      {
        actorId: approverId ?? req.initiatorId,
        action: "fee.schedule.approved",
        entity: "fee_schedule",
        entityId: s.id,
        schoolId: req.schoolId,
        metadata: { workflowRequestId: req.id, contentHash: pl.contentHash },
      },
      tx,
    );
  }

  /** APPROVED → DRAFT: discard the approval to change something. */
  async reopen(p: Principal, id: string): Promise<FeeScheduleDetailDto> {
    await this.db.runAsTenant(this.ctx(p), async (tx) => {
      if (!(await this.move(tx, id, "APPROVED", "DRAFT", { approvedAt: null, approvedById: null, submittedAt: null }))) {
        await this.load(tx, id); // 404 when absent
        throw new BadRequestException("Only an approved, unpublished schedule can be reopened");
      }
      await this.log(tx, p, "fee.schedule.reopen", "fee_schedule", id);
    });
    return this.getSchedule(p, id);
  }

  /**
   * Returned for revision: the approver sent it back, so its writer may pick
   * it up again. The request stays REVISION_REQUESTED and is resubmitted by
   * `submit` (or replaced, if somebody else resubmits).
   */
  async takeBack(p: Principal, id: string): Promise<FeeScheduleDetailDto> {
    await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const s = await this.load(tx, id);
      const req = s.approvalRequestId
        ? await tx.workflowRequest.findFirst({ where: { id: s.approvalRequestId }, select: { state: true } })
        : null;
      if (s.status !== "UNDER_REVIEW" || req?.state !== "REVISION_REQUESTED") {
        throw new BadRequestException("Only a schedule the approver sent back for revision can be taken back for editing");
      }
      await this.move(tx, id, "UNDER_REVIEW", "DRAFT", { submittedAt: null });
      await this.log(tx, p, "fee.schedule.take_back", "fee_schedule", id, { workflowRequestId: s.approvalRequestId });
    });
    return this.getSchedule(p, id);
  }

  // ---------------------------------------------------------------------------
  // Publish + generate
  // ---------------------------------------------------------------------------

  /** APPROVED → PUBLISHED (archiving the version it replaces), then bill. */
  async publish(p: Principal, id: string, opts: { issue: boolean }): Promise<FeeGenerationRunDto> {
    await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const s = await this.load(tx, id);
      if (this.problemsOf(s).length > 0) throw new BadRequestException("This schedule has problems — reopen it and fix them first");
      if (!(await this.move(tx, id, "APPROVED", "PUBLISHED", { publishedAt: new Date(), publishedById: p.userId }))) {
        throw new BadRequestException("Only an APPROVED schedule can be published");
      }
      if (s.supersedesId) await this.move(tx, s.supersedesId, "PUBLISHED", "ARCHIVED", { archivedAt: new Date() });
      await this.log(tx, p, "fee.schedule.publish", "fee_schedule", id, { supersedesId: s.supersedesId, issue: opts.issue });
    });
    return this.generate(p, id, opts);
  }

  /**
   * Bill every eligible pupil not already billed. Restartable: run it again
   * to pick up a pupil enrolled since, or to finish a run that died. Never
   * bills a pupil twice (database constraint), never re-bills one whose bill
   * from THIS version was cancelled (that was a decision), and reports every
   * pupil it did not bill with the reason.
   */
  async generate(p: Principal, id: string, opts: { issue: boolean }): Promise<FeeGenerationRunDto> {
    // 1. Claim: one RUNNING run per schedule. A stale one died with its process.
    const runId = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"fee_generation:" + id}))`;
      const s = await this.load(tx, id);
      if (s.status !== "PUBLISHED") throw new BadRequestException("Only a PUBLISHED schedule generates invoices");
      const running = await tx.feeGenerationRun.findFirst({ where: { scheduleId: id, status: "RUNNING" } });
      if (running) {
        if (Date.now() - running.heartbeatAt.getTime() < STALE_RUN_MS) {
          throw new ConflictException("Invoices for this schedule are being generated right now — wait for that run to finish");
        }
        await tx.feeGenerationRun.update({
          where: { id: running.id },
          data: { status: "FAILED", finishedAt: new Date(), error: "Interrupted — the server stopped mid-run. A later run finished the job." },
        });
      }
      const run = await tx.feeGenerationRun.create({
        data: { schoolId: p.schoolId, scheduleId: id, issue: opts.issue, startedById: p.userId },
        select: { id: true },
      });
      await this.log(tx, p, "fee.schedule.generate.start", "fee_generation_run", run.id, { scheduleId: id, issue: opts.issue });
      return run.id;
    });

    const skipped: RunDetail[] = [];
    const failed: RunDetail[] = [];
    let created = 0;
    let skippedCount = 0;
    let failedCount = 0;
    const billedStudents: string[] = [];
    let scheduleLabel = "";

    try {
      // 2. Plan from live records (one read transaction).
      const { s, plan } = await this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
        const s = await this.load(tx, id);
        return { s, plan: await this.plan(tx, s) };
      });
      scheduleLabel = s.term ? `${s.name} (${s.term.name}, ${s.session.name})` : `${s.name} (${s.session.name})`;
      const note = (rows: Array<{ studentId: string; name: string }>, reason: string) => {
        skippedCount += rows.length;
        for (const r of rows) if (skipped.length < DETAIL_CAP) skipped.push({ studentId: r.studentId, name: r.name, reason });
      };
      note(plan.alreadyBilled, "already holds an invoice from this schedule");
      note(plan.previouslyCancelled, "their invoice from this version was cancelled — raise one by hand if they should pay");
      note(plan.nothingApplies, "in scope, but no item on the schedule applies to them");
      await this.db.runAsTenant(this.ctx(p), (tx) =>
        tx.feeGenerationRun.update({
          where: { id: runId },
          data: { studentsTotal: plan.inScope, skipped: skippedCount, heartbeatAt: new Date() },
        }),
      );

      // 3. Write in chunks, each its own transaction.
      for (let i = 0; i < plan.toBill.length; i += GENERATION_CHUNK) {
        const chunk = plan.toBill.slice(i, i + GENERATION_CHUNK);
        try {
          const out = await this.db.runAsTenant(this.ctx(p), async (tx) => {
            const refs = await reserveInvoiceNumbers(tx, p.schoolId, chunk.length);
            const now = new Date();
            const rows = chunk.map((b, k) => ({ b, id: randomUUID(), reference: refs[k] }));
            // ON CONFLICT DO NOTHING: a pupil billed by a concurrent writer since
            // the plan was read is skipped by the partial unique index, not
            // double-billed — and reported below, not counted as created.
            await tx.invoice.createMany({
              skipDuplicates: true,
              data: rows.map(({ b, id: invId, reference }) => ({
                id: invId,
                schoolId: p.schoolId,
                studentId: b.studentId,
                reference,
                // A bill a waiver takes to zero owes nothing: PAID by the ONE
                // rule, never an ISSUED bill reminded about for ever.
                status: opts.issue ? invoiceStatusForNet(0, b.totalMinor) : ("DRAFT" as const),
                issuedAt: opts.issue ? now : null,
                currency: s.currency,
                totalMinor: b.totalMinor,
                dueDate: s.dueDate,
                academicSessionId: s.sessionId,
                termId: s.termId,
                scheduleId: s.id,
                scheduleLineageId: s.lineageId,
                generationRunId: runId,
                createdById: p.userId,
              })),
            });
            const written = new Set(
              (await tx.invoice.findMany({ where: { id: { in: rows.map((r) => r.id) } }, select: { id: true } })).map((r) => r.id),
            );
            const landed = rows.filter((r) => written.has(r.id));
            const missed = rows.filter((r) => !written.has(r.id));
            if (landed.length > 0) {
              await tx.invoiceLineItem.createMany({
                data: landed.flatMap(({ b, id: invId }) => [
                  ...b.items.map((it) => ({
                    schoolId: p.schoolId,
                    invoiceId: invId,
                    description: it.name,
                    amountMinor: it.amountMinor,
                    quantity: 1,
                    source: FEE_SOURCES.TUITION,
                    feeScheduleItemId: it.id,
                    allocationPriority: it.allocationPriority,
                    refundable: it.refundable,
                  })),
                  // Each standing discount its OWN negative line, under its own
                  // source (never negative tuition), linked to the discount so
                  // "which bills has it reached" is a query, not a guess.
                  ...b.discounts.map((dl) => ({
                    schoolId: p.schoolId,
                    invoiceId: invId,
                    description: dl.description,
                    amountMinor: -dl.amountMinor,
                    quantity: 1,
                    source: FEE_SOURCES.ADJUSTMENT,
                    studentDiscountId: dl.discountId,
                  })),
                ]),
              });
              for (const r of landed) {
                await this.audit.record(
                  {
                    actorId: p.userId,
                    action: "fee.invoice.create",
                    entity: "invoice",
                    entityId: r.id,
                    schoolId: p.schoolId,
                    metadata: {
                      studentId: r.b.studentId,
                      totalMinor: r.b.totalMinor,
                      discountMinor: r.b.discountMinor,
                      studentDiscountIds: r.b.discounts.map((dl) => dl.discountId),
                      scheduleId: s.id,
                      generationRunId: runId,
                      issued: opts.issue,
                    },
                  },
                  tx,
                );
              }
            }
            // Credit the families already hold pays these bills now (fees/
            // credit-apply.ts). ONE grouped query finds who has any, so a
            // 200-pupil chunk does the per-bill work only for those few.
            if (opts.issue && landed.length > 0) {
              const holders = await pupilsWithCredit(tx, landed.map((r) => r.b.studentId));
              for (const r of landed) {
                if (!holders.has(r.b.studentId)) continue;
                await applyCreditToInvoiceInTx(tx, { schoolId: p.schoolId, actorId: p.userId, audit: this.audit, trigger: "INVOICE_ISSUED" }, r.id);
              }
            }
            await tx.feeGenerationRun.update({
              where: { id: runId },
              data: { created: { increment: landed.length }, skipped: { increment: missed.length }, heartbeatAt: new Date() },
            });
            return { landed, missed };
          });
          created += out.landed.length;
          billedStudents.push(...out.landed.map((r) => r.b.studentId));
          note(
            out.missed.map((r) => ({ studentId: r.b.studentId, name: r.b.name })),
            "billed by someone else while this run was working (or the invoice number was already taken)",
          );
          // `note` incremented skippedCount; the DB counter was incremented above.
        } catch (err) {
          failedCount += chunk.length;
          for (const b of chunk) {
            if (failed.length < DETAIL_CAP) failed.push({ studentId: b.studentId, name: b.name, reason: String((err as Error).message ?? err).slice(0, 200) });
          }
          this.logger.error(`fee generation chunk failed for schedule ${id}: ${String(err)}`);
          await this.db.runAsTenant(this.ctx(p), (tx) =>
            tx.feeGenerationRun.update({ where: { id: runId }, data: { failed: { increment: chunk.length }, heartbeatAt: new Date() } }),
          );
        }
      }

      await this.db.runAsTenant(this.ctx(p), async (tx) => {
        await tx.feeGenerationRun.update({
          where: { id: runId },
          data: {
            status: failedCount > 0 ? "FAILED" : "COMPLETED",
            finishedAt: new Date(),
            skippedDetail: skipped as unknown as Prisma.InputJsonValue,
            failedDetail: failed as unknown as Prisma.InputJsonValue,
            error: failedCount > 0 ? `${failedCount} pupil(s) could not be billed — run it again to retry them` : null,
          },
        });
        await this.log(tx, p, "fee.schedule.generate.finish", "fee_generation_run", runId, { created, skipped: skippedCount, failed: failedCount });
      });
    } catch (err) {
      // The run says what happened rather than sitting RUNNING for ever.
      await this.db.runAsTenant(this.ctx(p), (tx) =>
        tx.feeGenerationRun.update({
          where: { id: runId },
          data: {
            status: "FAILED",
            finishedAt: new Date(),
            error: String((err as Error).message ?? err).slice(0, 500),
            skippedDetail: skipped as unknown as Prisma.InputJsonValue,
            failedDetail: failed as unknown as Prisma.InputJsonValue,
          },
        }),
      );
      throw err;
    }

    // 4. Families told AFTER the money is committed, and only if issued.
    if (opts.issue && billedStudents.length > 0) await this.tellFamilies(p, runId, billedStudents, scheduleLabel);
    return this.loadRun(p, runId);
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  /**
   * Who would be billed what — from LIVE records, by the ONE rule in
   * `chargesForPupil`. Shared by preview, submit (its summary) and generate,
   * so the approver, the preview and the bills cannot disagree.
   */
  private async plan(tx: TenantTx, s: LoadedSchedule) {
    const [pupils, enrolments, firsts, boarders, riders, existing, standing] = await Promise.all([
      tx.user.findMany({ where: ON_ROLL_STUDENT, select: { id: true, name: true }, orderBy: [{ name: "asc" }, { id: "asc" }] }),
      tx.enrollment.findMany({
        where: { status: "ACTIVE" },
        select: { studentId: true, classId: true, class: { select: { name: true, level: true, stream: true } } },
      }),
      tx.enrollment.groupBy({ by: ["studentId"], _min: { enrolledAt: true } }),
      tx.hostelAllocation.findMany({ where: { status: "ACTIVE" }, select: { studentId: true } }),
      tx.transportAssignment.findMany({ where: { status: "ACTIVE", passengerType: "STUDENT" }, select: { passengerId: true, routeId: true } }),
      tx.invoice.findMany({ where: { scheduleLineageId: s.lineageId }, select: { studentId: true, status: true, scheduleId: true } }),
      // Oldest approved first: the order `discountsForBill` stacks them in.
      tx.studentDiscount.findMany({
        where: { status: "ACTIVE", sessionId: s.sessionId },
        orderBy: [{ approvedAt: "asc" }, { id: "asc" }],
        select: {
          id: true,
          studentId: true,
          discountType: true,
          amountMinor: true,
          percentBp: true,
          maxAmountMinor: true,
          categoryId: true,
          currency: true,
          termId: true,
          sessionId: true,
          category: { select: { name: true } },
        },
      }),
    ]);
    const facts = new Map<string, PupilFeeFacts & { className: string | null }>();
    for (const u of pupils) {
      facts.set(u.id, { studentId: u.id, classIds: [], levels: [], streams: [], boarding: false, routeIds: [], firstEnrolledAt: null, className: null });
    }
    for (const e of enrolments) {
      const f = facts.get(e.studentId) as (PupilFeeFacts & { className: string | null; classIds: string[]; levels: number[]; streams: string[] }) | undefined;
      if (!f) continue;
      f.classIds.push(e.classId);
      if (e.class.level != null) f.levels.push(e.class.level);
      if (e.class.stream) f.streams.push(e.class.stream);
      f.className ??= e.class.name;
    }
    for (const g of firsts) {
      const f = facts.get(g.studentId);
      if (f) f.firstEnrolledAt = g._min.enrolledAt ?? null;
    }
    for (const b of boarders) {
      const f = facts.get(b.studentId);
      if (f) f.boarding = true;
    }
    for (const r of riders) {
      const f = facts.get(r.passengerId) as (PupilFeeFacts & { routeIds: string[] }) | undefined;
      if (f) f.routeIds.push(r.routeId);
    }
    const live = new Set(existing.filter((i) => i.status !== "CANCELLED").map((i) => i.studentId));
    const cancelledHere = new Set(existing.filter((i) => i.status === "CANCELLED" && i.scheduleId === s.id).map((i) => i.studentId));

    const schedule = {
      rules: s.rules.filter((r) => !r.scheduleItemId),
      items: s.items.map((i) => ({ ...i, rules: s.rules.filter((r) => r.scheduleItemId === i.id) })),
    };
    const ctx = { sessionStart: s.session.startDate };

    // Standing discounts covering THIS bill's period, per pupil. One in another
    // currency is never converted (there is no FX rate here) — it is counted
    // and named in the preview instead of silently doing nothing.
    const bill = { sessionId: s.sessionId, termId: s.termId };
    const discountsOf = new Map<string, typeof standing>();
    let wrongCurrency = 0;
    for (const d of standing) {
      if (!discountCoversPeriod(d, bill)) continue;
      if (d.currency !== s.currency) {
        wrongCurrency += 1;
        continue;
      }
      const list = discountsOf.get(d.studentId) ?? [];
      list.push(d);
      discountsOf.set(d.studentId, list);
    }
    let unreached = 0;

    type DiscountLine = { discountId: string; amountMinor: number; description: string };
    const toBill: Array<{
      studentId: string;
      name: string;
      className: string | null;
      /** NET — what the bill will say is owed. */
      totalMinor: number;
      grossMinor: number;
      discountMinor: number;
      items: typeof schedule.items;
      discounts: DiscountLine[];
    }> = [];
    const alreadyBilled: Array<{ studentId: string; name: string }> = [];
    const previouslyCancelled: Array<{ studentId: string; name: string }> = [];
    const nothingApplies: Array<{ studentId: string; name: string }> = [];
    let inScope = 0;
    for (const u of pupils) {
      const f = facts.get(u.id)!;
      const items = chargesForPupil(schedule, f, ctx);
      if (items === null) continue;
      inScope += 1;
      if (live.has(u.id)) alreadyBilled.push({ studentId: u.id, name: u.name });
      else if (cancelledHere.has(u.id)) previouslyCancelled.push({ studentId: u.id, name: u.name });
      else if (items.length === 0) nothingApplies.push({ studentId: u.id, name: u.name });
      else {
        const own = discountsOf.get(u.id) ?? [];
        const priced = discountsForBill(
          items.map((it) => ({ id: it.id, categoryId: it.categoryId, amountMinor: it.amountMinor, allocationPriority: it.allocationPriority })),
          own,
        );
        const discounts: DiscountLine[] = [];
        priced.applied.forEach((a, k) => {
          const d = own[k];
          if (a.amountMinor <= 0) {
            unreached += 1; // e.g. a boarding discount on a bill with no boarding line
            return;
          }
          discounts.push({
            discountId: d.id,
            amountMinor: a.amountMinor,
            description: STUDENT_DISCOUNT_LABELS[d.discountType] + (d.category ? ` (${d.category.name})` : ""),
          });
        });
        toBill.push({
          studentId: u.id,
          name: u.name,
          className: f.className,
          totalMinor: priced.netMinor,
          grossMinor: sumMinor(items),
          discountMinor: priced.discountMinor,
          items,
          discounts,
        });
      }
    }
    // ONE currency: every bill a schedule raises is in the schedule's own.
    const totalMinor = toBill.reduce((n, b) => n + b.totalMinor, 0);
    const grossMinor = toBill.reduce((n, b) => n + b.grossMinor, 0);
    const discountNotes: string[] = [];
    if (wrongCurrency > 0)
      discountNotes.push(`${wrongCurrency} active discount(s) for this period are in another currency and will not be applied — there is no exchange rate here.`);
    if (unreached > 0)
      discountNotes.push(`${unreached} active discount(s) reach nothing on these bills (their category has no line on the schedule for that pupil).`);
    return {
      onRoll: pupils.length,
      inScope,
      toBill,
      totalMinor,
      grossMinor,
      discountMinor: grossMinor - totalMinor,
      discountNotes,
      alreadyBilled,
      previouslyCancelled,
      nothingApplies,
    };
  }

  private problemsOf(s: LoadedSchedule): string[] {
    const problems = feeScheduleProblems({
      items: s.items.map((i) => ({ ...i, rules: s.rules.filter((r) => r.scheduleItemId === i.id) })),
      rules: s.rules.filter((r) => !r.scheduleItemId),
      sessionStart: s.session.startDate,
    });
    if (s.term && s.term.sessionId !== s.sessionId) problems.push("The term is not part of the chosen session.");
    for (const i of s.items) if (!i.category.active) problems.push(`"${i.name}" is filed under an inactive category (${i.category.name}).`);
    return problems;
  }

  /** What the approver approves — every field a bill is made from, in a
   *  canonical order. Item/rule ids are excluded (a resubmission of identical
   *  content is the same decision); everything priced or targeted is in. */
  private contentHash(s: LoadedSchedule): string {
    const canon = {
      currency: s.currency,
      dueDate: s.dueDate.toISOString().slice(0, 10),
      sessionId: s.sessionId,
      termId: s.termId,
      rules: s.rules.filter((r) => !r.scheduleItemId).map((r) => `${r.kind}:${r.value ?? ""}`).sort(),
      items: s.items
        .map((i) => ({
          name: i.name,
          categoryId: i.categoryId,
          amountMinor: i.amountMinor,
          mandatory: i.mandatory,
          refundable: i.refundable,
          allocationPriority: i.allocationPriority,
          rules: s.rules.filter((r) => r.scheduleItemId === i.id).map((r) => `${r.kind}:${r.value ?? ""}`).sort(),
        }))
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    };
    return createHash("sha256").update(JSON.stringify(canon)).digest("hex");
  }

  /**
   * Move a schedule along the state machine — the ONE writer of `status`.
   * Asserts the transition is one `FEE_SCHEDULE_TRANSITIONS` allows, then
   * CLAIMS it (`updateMany` on the current status), so two people pressing
   * the same button cannot both win. Returns whether this caller won.
   */
  private async move(
    tx: TenantTx,
    id: string,
    from: FeeScheduleStatusValue,
    to: FeeScheduleStatusValue,
    data: Prisma.FeeScheduleUpdateManyMutationInput = {},
  ): Promise<boolean> {
    if (!canTransitionFeeSchedule(from, to)) throw new Error(`fee schedule cannot move ${from} -> ${to}`);
    const r = await tx.feeSchedule.updateMany({ where: { id, status: from }, data: { ...data, status: to } });
    return r.count === 1;
  }

  private async load(tx: TenantTx, id: string): Promise<LoadedSchedule> {
    const s = await tx.feeSchedule.findFirst({
      where: { id },
      include: { items: { include: { category: true } }, rules: true, session: true, term: true },
    });
    if (!s) throw new NotFoundException("Fee schedule not found");
    return s;
  }

  private async loadDraft(tx: TenantTx, id: string): Promise<LoadedSchedule> {
    const s = await this.load(tx, id);
    if (s.status !== "DRAFT") {
      throw new BadRequestException(
        s.status === "PUBLISHED"
          ? "A published schedule is never edited — create a new version of it"
          : s.status === "UNDER_REVIEW"
            ? "This schedule is awaiting approval and cannot be changed (if it was sent back, take it back for editing first)"
            : s.status === "APPROVED"
              ? "This schedule is approved — reopen it to change it (it will need approving again)"
              : "This schedule is archived",
      );
    }
    return s;
  }

  /** Another version of this lineage that is not yet published or archived. */
  private async inFlightVersion(tx: TenantTx, lineageId: string, exceptId: string) {
    return tx.feeSchedule.findFirst({
      where: { lineageId, id: { not: exceptId }, status: { in: ["DRAFT", "UNDER_REVIEW", "APPROVED"] } },
      select: { id: true, version: true, status: true },
    });
  }

  private async assertPeriod(tx: TenantTx, sessionId: string, termId: string | null): Promise<void> {
    const session = await tx.academicSession.findFirst({ where: { id: sessionId }, select: { id: true } });
    if (!session) throw new NotFoundException("Session not found");
    if (termId) {
      const term = await tx.term.findFirst({ where: { id: termId }, select: { sessionId: true } });
      if (!term) throw new NotFoundException("Term not found");
      if (term.sessionId !== sessionId) throw new BadRequestException("That term belongs to a different session");
    }
  }

  private async assertCategory(tx: TenantTx, categoryId: string): Promise<void> {
    const c = await tx.feeCategory.findFirst({ where: { id: categoryId }, select: { active: true } });
    if (!c) throw new NotFoundException("Category not found");
    if (!c.active) throw new BadRequestException("That category is inactive — reactivate it or choose another");
  }

  /** The thing a rule names must exist in THIS school, and be the right KIND
   *  of thing — a STUDENT rule naming a teacher is refused, not stored. */
  private async assertRuleTarget(tx: TenantTx, kind: FeeEligibilityKindValue, value: string | null): Promise<void> {
    if (kind === "CLASS") {
      if (!(await tx.class.findFirst({ where: { id: value! }, select: { id: true } }))) throw new NotFoundException("Class not found");
    } else if (kind === "ROUTE" && value) {
      if (!(await tx.transportRoute.findFirst({ where: { id: value }, select: { id: true } }))) throw new NotFoundException("Route not found");
    } else if (kind === "STUDENT") {
      if (!(await tx.user.findFirst({ where: { id: value!, ...ON_ROLL_STUDENT }, select: { id: true } }))) {
        throw new NotFoundException("No pupil on roll with that id");
      }
    }
  }

  private async ruleValueLabels(tx: TenantTx, rules: Array<{ id: string; kind: FeeEligibilityKindValue; value: string | null }>) {
    const ids = (k: FeeEligibilityKindValue) => rules.filter((r) => r.kind === k && r.value).map((r) => r.value!);
    const [classes, routes, pupils] = await Promise.all([
      ids("CLASS").length ? tx.class.findMany({ where: { id: { in: ids("CLASS") } }, select: { id: true, name: true } }) : [],
      ids("ROUTE").length ? tx.transportRoute.findMany({ where: { id: { in: ids("ROUTE") } }, select: { id: true, name: true } }) : [],
      ids("STUDENT").length ? tx.user.findMany({ where: { id: { in: ids("STUDENT") } }, select: { id: true, name: true } }) : [],
    ]);
    const names = new Map<string, string>([...classes, ...routes, ...pupils].map((r) => [r.id, r.name]));
    const out = new Map<string, string>();
    for (const r of rules) {
      if (r.kind === "LEVEL") out.set(r.id, `Level ${r.value}`);
      else if (r.kind === "STREAM") out.set(r.id, r.value ?? "");
      else if (r.kind === "ROUTE" && !r.value) out.set(r.id, "Any route");
      else if (r.value) out.set(r.id, names.get(r.value) ?? "(no longer exists)");
    }
    return out;
  }

  private async liveInvoiceCounts(tx: TenantTx, scheduleIds: string[]): Promise<Map<string, number>> {
    if (scheduleIds.length === 0) return new Map();
    const rows = await tx.invoice.groupBy({
      by: ["scheduleId"],
      where: { scheduleId: { in: scheduleIds }, status: { not: "CANCELLED" } },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.scheduleId as string, r._count._all]));
  }

  private async namesOf(tx: TenantTx, ids: Array<string | null>): Promise<Map<string, string>> {
    const want = [...new Set(ids.filter((x): x is string => !!x))];
    if (want.length === 0) return new Map();
    const rows = await tx.user.findMany({ where: { id: { in: want } }, select: { id: true, name: true } });
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  private toSummary(
    s: { id: string; name: string; version: number; status: FeeScheduleStatusValue; sessionId: string; termId: string | null; currency: string; dueDate: Date; updatedAt: Date; session: { name: string }; term: { name: string } | null },
    itemCount: number,
    invoiceCount: number,
  ): FeeScheduleSummaryDto {
    return {
      id: s.id,
      name: s.name,
      version: s.version,
      status: s.status,
      sessionId: s.sessionId,
      sessionName: s.session.name,
      termId: s.termId,
      termName: s.term?.name ?? null,
      currency: s.currency,
      dueDate: s.dueDate,
      itemCount,
      invoiceCount,
      updatedAt: s.updatedAt,
    };
  }

  private toRunDto(
    r: { id: string; scheduleId: string; status: "RUNNING" | "COMPLETED" | "FAILED"; issue: boolean; studentsTotal: number; created: number; skipped: number; failed: number; skippedDetail: unknown; failedDetail: unknown; error: string | null; startedById: string; startedAt: Date; finishedAt: Date | null },
    names: Map<string, string>,
  ): FeeGenerationRunDto {
    const skippedDetail = (r.skippedDetail as RunDetail[] | null) ?? [];
    const failedDetail = (r.failedDetail as RunDetail[] | null) ?? [];
    return {
      id: r.id,
      scheduleId: r.scheduleId,
      status: r.status,
      issue: r.issue,
      studentsTotal: r.studentsTotal,
      created: r.created,
      skipped: r.skipped,
      failed: r.failed,
      skippedDetail,
      failedDetail,
      detailTruncated: skippedDetail.length < r.skipped || failedDetail.length < r.failed,
      error: r.error,
      startedById: r.startedById,
      startedByName: names.get(r.startedById) ?? null,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
    };
  }

  /**
   * Tell each FAMILY what was billed for THEIR children.
   *
   * This sent ONE message to every guardian in the run — "The school has
   * issued fees for First Term" — so a family with three children learned
   * neither which child was billed nor for how much, and had to open Fees to
   * find out. Each family now gets its own message naming each of their billed
   * children, what each bill is for, the invoice number, amount and due date
   * (fees/bill-facts.ts).
   *
   * Still bounded the way the single message was meant to be: facts are read
   * in batches of 1,000 bills (seven queries a batch), and the messages are
   * written by `enqueueEach` at NOTIFY_CHUNK per transaction — a 2,000-pupil
   * run is ten transactions, not two thousand.
   */
  private async tellFamilies(p: Principal, runId: string, studentIds: string[], label: string): Promise<void> {
    try {
      const { invoiceIds, links, paidBy } = await this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
        const invoices = await tx.invoice.findMany({
          where: { generationRunId: runId, studentId: { in: studentIds }, status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID"] } },
          select: { id: true },
        });
        const links = await tx.parentChild.findMany({ where: { studentId: { in: studentIds } }, select: { parentId: true, studentId: true } });
        // What credit already paid on each (applied when the bill was issued).
        const paidBy = invoices.length ? await netPaidByInvoice(tx, { invoiceId: { in: invoices.map((i) => i.id) } }) : new Map<string, number>();
        return { invoiceIds: invoices.map((i) => i.id), links, paidBy };
      });
      const facts: BillFacts[] = [];
      for (let i = 0; i < invoiceIds.length; i += 1000) {
        const part = await this.db.runAsTenantReadOnly(this.ctx(p), (tx) => billFacts(tx, invoiceIds.slice(i, i + 1000)));
        facts.push(...part.values());
      }
      const billsOf = new Map<string, BillFacts[]>();
      for (const f of facts) billsOf.set(f.studentId, [...(billsOf.get(f.studentId) ?? []), f]);
      const forGuardian = new Map<string, BillFacts[]>();
      for (const l of links) {
        const own = billsOf.get(l.studentId);
        if (own) forGuardian.set(l.parentId, [...(forGuardian.get(l.parentId) ?? []), ...own]);
      }
      const fmt = defaultBillFmt(formatMoney);
      await this.notifications.enqueueEach(
        this.ctx(p),
        [...forGuardian].map(([recipientId, bills]) => ({
          recipientId,
          type: "INVOICE_ISSUED" as const,
          ...familyMessage(
            bills,
            "New school fees invoice",
            `The school has issued fees for ${label}. Open Fees in the portal to see each bill and how to pay.` +
              creditLines(bills, paidBy),
            fmt,
          ),
          data: { invoiceIds: bills.map((b) => b.invoiceId) },
          channels: ["EMAIL" as const],
        })),
      );
    } catch (err) {
      // Best effort: a notification failure never undoes a bill that is real.
      this.logger.error(`fee schedule family notice failed: ${String(err)}`);
    }
  }

  private async tellWriters(actor: TenantContext, title: string, body: string, scheduleId: string): Promise<void> {
    try {
      await this.notifications.notifyPermissionHolders(actor, FEES_PERMISSIONS.FEE_SCHEDULE_WRITE, {
        type: "WORKFLOW_UPDATE",
        title,
        body,
        data: { feeScheduleId: scheduleId },
        channels: [],
      });
    } catch (err) {
      this.logger.warn(`fee schedule notice failed: ${String(err)}`);
    }
  }

  private async log(tx: TenantTx, p: Principal, action: string, entity: string, entityId: string, metadata?: Record<string, unknown>) {
    await this.audit.record({ actorId: p.userId, action, entity, entityId, schoolId: p.schoolId, metadata }, tx);
  }
}

/** "Credit already on the account paid ₦X of INV-…; ₦Y is left." — one line per bill credit touched. */
function creditLines(bills: BillFacts[], paidBy: Map<string, number>): string {
  const lines = bills
    .filter((b) => (paidBy.get(b.invoiceId) ?? 0) > 0)
    .map((b) => {
      const paid = paidBy.get(b.invoiceId) ?? 0;
      const left = b.totalMinor - paid;
      return `Credit already on the account paid ${formatMoney(paid, b.currency)} of ${b.reference}${left <= 0 ? " — nothing is left to pay on it." : `; ${formatMoney(left, b.currency)} is left to pay.`}`;
    });
  return lines.length ? `\n\n${lines.join("\n")}` : "";
}
