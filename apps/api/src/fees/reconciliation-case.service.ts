// =============================================================================
// Reconciliation cases (finance stage 7d)
// =============================================================================
// What a PERSON does with a case: own it, close it saying what it was, or ask a
// second fee approver to write it off — and the dashboard that shows the open
// ones by age, owner and money. Cases are OPENED by whatever records a
// settlement and by a re-match (reconciliation-case-record.ts); one is opened
// here only for a card payment no settlement has covered.
//
//   OPEN      nobody has it yet.
//   ASSIGNED  somebody still at the school who can work it (fee.reconcile.manage).
//   RESOLVED  a person said what it was (EXPLAINED / LEDGER_CORRECTED /
//             PROVIDER_CORRECTED), or the ledger caught up (MATCHED), or the
//             line's problem changed and a new case names it (SUPERSEDED).
//   WRITTEN_OFF  a DIFFERENT fee approver agreed it will not be recovered.
//
// No ledger posting happens here: a case records agreement and disagreement
// between the provider's money and our books; correcting the books is done
// through the books' own doors (approve, reallocate, refund), each with its own
// controls, and then the case is closed — by a re-match, or by a person.
// =============================================================================

import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { Prisma } from "@sms/db";
import {
  FEES_PERMISSIONS,
  OPEN_RECON_CASE_STATUSES,
  RECON_AGEING_BUCKETS,
  RECON_RESOLUTIONS,
  RECON_RESOLUTION_LABELS,
  reconCaseIsShortfall,
  RECON_WRITE_OFF_CHAIN,
  formatMoney,
  inFinanceReadScope,
  reconAgeingBucket,
  reconCaseFigures,
  reconCaseReason,
  type ReconAssigneeDto,
  type ReconCaseDetailDto,
  type ReconCaseDto,
  type ReconCasePageDto,
  type ReconResolution,
  type ReconSummaryDto,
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
import { hasSecondApprover, holdersOf, noSecondApproverMessage } from "../common/approvers";
import { assertStillHere } from "../common/still-here";
import { reserveDocumentNumbers } from "./invoice-number";
import { closedYearWindow, type ClosedYearWindow } from "./closed-year";

const PAGE_SIZE = 50;
const OPEN = [...OPEN_RECON_CASE_STATUSES] as string[];
const CLOSED = ["RESOLVED", "WRITTEN_OFF"];
const DAY_MS = 86_400_000;

export type ReconWriteOffPayload = {
  caseId: string;
  number: string;
  differenceMinor: number;
  currency: string;
  note: string;
  summary: string;
  /** Set when the request CLOSES a shortfall case with this resolution; absent
   *  for a write-off. The same second approver decides both. */
  resolution?: ReconResolution;
};

type CaseRow = {
  id: string;
  number: string;
  type: string;
  status: string;
  settlementTransactionId: string | null;
  paymentId: string | null;
  reference: string | null;
  currency: string;
  expectedMinor: number | null;
  actualMinor: number;
  differenceMinor: number;
  reason: string;
  assignedToId: string | null;
  assignedAt: Date | null;
  resolution: string | null;
  resolutionNote: string | null;
  resolvedById: string | null;
  resolvedAt: Date | null;
  writeOffRequestId: string | null;
  createdAt: Date;
};

@Injectable()
export class ReconciliationCaseService {
  private readonly logger = new Logger("ReconciliationCase");

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly workflow: WorkflowService,
    hooks: WorkflowHooksService,
    private readonly notifications: NotificationService,
  ) {
    // IN the approval's transaction: a case closed while the write-off waited
    // refuses the approval, and the approver is told why.
    hooks.onFinalized(async (tx, req) => {
      if (req.type === "RECON_WRITE_OFF") await this.applyWriteOff(tx, req);
      if (req.type === "RECON_SETTLEMENT_CONFIRM") await this.applySettlementConfirmation(tx, req);
    });
  }

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  /** SECURITY: 404, not 403 — a case names a pupil's payment and its money. */
  private assertFinance(p: Principal, what = "Case not found"): void {
    if (!inFinanceReadScope(p.roles)) throw new NotFoundException(what);
  }

  private canManage(p: Principal): boolean {
    return p.permissions.includes(FEES_PERMISSIONS.FEE_RECONCILE_MANAGE);
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  /** The dashboard — over EVERY open case, never narrowed by the list's filter. */
  async summary(p: Principal): Promise<ReconSummaryDto> {
    this.assertFinance(p, "Not found");
    const now = new Date();
    const since30 = new Date(now.getTime() - 30 * DAY_MS);
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const [byStatus, mine, pending, byType, ageing, oldest, closed] = await Promise.all([
        tx.reconciliationCase.groupBy({ by: ["status"], where: { status: { in: OPEN } }, _count: { _all: true } }),
        tx.reconciliationCase.count({ where: { status: "ASSIGNED", assignedToId: p.userId } }),
        tx.reconciliationCase.count({ where: { status: { in: OPEN }, writeOffRequestId: { not: null } } }),
        tx.reconciliationCase.groupBy({ by: ["type"], where: { status: { in: OPEN } }, _count: { _all: true } }),
        // Bucketed IN SQL, per currency — money is never added across currencies.
        tx.$queryRaw<Array<{ days: number; currency: string; n: number; minor: number }>>`
          SELECT LEAST(floor(extract(epoch FROM (${now}::timestamp - "createdAt")) / 86400), 91)::int AS days,
                 currency, count(*)::int AS n, SUM("differenceMinor")::float8 AS minor
            FROM reconciliation_case
           WHERE status IN ('OPEN', 'ASSIGNED')
           GROUP BY 1, 2`,
        tx.reconciliationCase.findFirst({ where: { status: { in: OPEN } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { createdAt: true } }),
        tx.reconciliationCase.groupBy({ by: ["status"], where: { status: { in: CLOSED }, resolvedAt: { gte: since30 } }, _count: { _all: true } }),
      ]);
      const count = (rows: Array<{ status: string; _count: { _all: number } }>, s: string) => rows.find((r) => r.status === s)?._count._all ?? 0;
      const buckets = RECON_AGEING_BUCKETS.map((b) => ({ bucket: b.key as string, label: b.label as string, count: 0, amounts: new Map<string, number>() }));
      for (const r of ageing) {
        const b = buckets.find((x) => x.bucket === reconAgeingBucket(r.days))!;
        b.count += r.n;
        b.amounts.set(r.currency, (b.amounts.get(r.currency) ?? 0) + Number(r.minor));
      }
      const open = count(byStatus, "OPEN");
      const assigned = count(byStatus, "ASSIGNED");
      return {
        open: open + assigned,
        assigned,
        unassigned: open,
        mine,
        writeOffsPending: pending,
        byType: Object.fromEntries(byType.map((t) => [t.type, t._count._all])),
        ageing: buckets.map((b) => ({
          bucket: b.bucket,
          label: b.label,
          count: b.count,
          amounts: [...b.amounts.entries()].sort(([a], [c]) => a.localeCompare(c)).map(([currency, minor]) => ({ currency, minor })),
        })),
        oldestOpenAt: oldest?.createdAt ?? null,
        closedLast30: count(closed, "RESOLVED") + count(closed, "WRITTEN_OFF"),
        writtenOffLast30: count(closed, "WRITTEN_OFF"),
      };
    });
  }

  /** Open cases OLDEST FIRST (a queue: the oldest has waited longest); closed
   *  ones NEWEST CLOSED first (a record). Paged and counted, filtered in SQL. */
  async list(
    p: Principal,
    opts: { view?: "open" | "closed"; status?: string; type?: string; assignee?: "me" | "none"; page?: number; year?: number },
  ): Promise<ReconCasePageDto> {
    this.assertFinance(p, "Not found");
    const view = opts.view ?? "open";
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    const statuses = view === "open" ? OPEN : CLOSED;
    if (opts.status && !statuses.includes(opts.status)) {
      throw new BadRequestException(`A ${view} case is ${statuses.join(" or ").toLowerCase()} — ${opts.status.toLowerCase()} is under the other view.`);
    }
    if (opts.year !== undefined && (opts.year < 2000 || opts.year > 2100)) throw new BadRequestException("year must be between 2000 and 2100");
    const orderBy: Prisma.ReconciliationCaseOrderByWithRelationInput[] =
      view === "open" ? [{ createdAt: "asc" }, { id: "asc" }] : [{ resolvedAt: "desc" }, { id: "desc" }];
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      // The CLOSED record only grows — read a calendar year at a time, the
      // school's year, so the page and its count stay the size of a year.
      // Measured at 180,000 closed cases: the lifetime count 135 ms (a scan),
      // one year's 0.05 ms.
      let window: ClosedYearWindow | null = null;
      if (view === "closed") {
        const [newest, oldest] = await Promise.all([
          tx.reconciliationCase.findFirst({ where: { status: { in: CLOSED } }, orderBy: [{ resolvedAt: "desc" }, { id: "desc" }], select: { resolvedAt: true } }),
          tx.reconciliationCase.findFirst({ where: { status: { in: CLOSED } }, orderBy: [{ resolvedAt: "asc" }, { id: "asc" }], select: { resolvedAt: true } }),
        ]);
        window = await closedYearWindow(tx, p.schoolId, newest?.resolvedAt, oldest?.resolvedAt, opts.year);
        if (!window) return { view, items: [], total: 0, page, pageSize: PAGE_SIZE, year: null, firstYear: null, lastYear: null };
      }
      const where: Prisma.ReconciliationCaseWhereInput = {
        status: opts.status ? opts.status : { in: statuses },
        ...(opts.type ? { type: opts.type } : {}),
        ...(opts.assignee === "me" ? { assignedToId: p.userId } : opts.assignee === "none" ? { assignedToId: null } : {}),
        ...(window ? { resolvedAt: { gte: window.from, lt: window.to } } : {}),
      };
      const [rows, total] = await Promise.all([
        tx.reconciliationCase.findMany({ where, orderBy, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
        tx.reconciliationCase.count({ where }),
      ]);
      return {
        view,
        items: await this.toDtos(tx, rows),
        total,
        page,
        pageSize: PAGE_SIZE,
        year: window?.year ?? null,
        firstYear: window?.firstYear ?? null,
        lastYear: window?.lastYear ?? null,
      };
    });
  }

  async detail(p: Principal, id: string): Promise<ReconCaseDetailDto> {
    this.assertFinance(p);
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const row = await tx.reconciliationCase.findFirst({ where: { id } });
      if (!row) throw new NotFoundException("Case not found");
      const [dto] = await this.toDtos(tx, [row]);
      const line = row.settlementTransactionId
        ? await tx.settlementTransaction.findFirst({
            where: { id: row.settlementTransactionId },
            select: { providerReference: true, amountMinor: true, feeMinor: true, matchStatus: true, settlement: { select: { provider: true, providerSettlementId: true } } },
          })
        : null;
      return {
        case: dto,
        line: line
          ? { providerReference: line.providerReference, amountMinor: line.amountMinor, feeMinor: line.feeMinor, matchStatus: line.matchStatus, provider: line.settlement.provider, providerSettlementId: line.settlement.providerSettlementId }
          : null,
        canManage: this.canManage(p),
      };
    });
  }

  /** Who a case can be given to: still here, and able to work it. */
  async assignees(p: Principal): Promise<ReconAssigneeDto[]> {
    this.assertFinance(p, "Not found");
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const ids = await holdersOf(tx, FEES_PERMISSIONS.FEE_RECONCILE_MANAGE);
      const users = await tx.user.findMany({ where: { id: { in: ids }, status: "ACTIVE" }, select: { id: true, name: true }, orderBy: [{ name: "asc" }, { id: "asc" }] });
      return users.map((u) => ({ id: u.id, name: u.name }));
    });
  }

  // ---------------------------------------------------------------------------
  // Open (a card payment no settlement has covered)
  // ---------------------------------------------------------------------------

  async openForUnsettledPayment(p: Principal, paymentId: string): Promise<ReconCaseDto> {
    this.assertFinance(p, "Payment not found");
    try {
      return await this.db.runAsTenant(this.ctx(p), async (tx) => {
        const pay = await tx.payment.findFirst({
          where: { id: paymentId },
          select: { id: true, kind: true, status: true, method: true, manual: true, amountMinor: true, reference: true, invoice: { select: { currency: true } } },
        });
        if (!pay) throw new NotFoundException("Payment not found");
        if (pay.kind !== "PAYMENT" || pay.status !== "POSTED" || pay.method !== "CARD" || pay.manual) {
          throw new BadRequestException("Only a posted card payment taken online can be waiting on a provider's settlement.");
        }
        const live = await tx.reconciliationCase.findFirst({ where: { type: "UNSETTLED", paymentId, status: { in: OPEN } } });
        if (live) return (await this.toDtos(tx, [live]))[0];
        const settled = await tx.settlementTransaction.findFirst({ where: { matchedPaymentId: paymentId }, select: { id: true } });
        if (settled) throw new BadRequestException("A settlement already covers this payment — it is not waiting on the provider.");
        const attempt = await tx.paymentAttempt.findFirst({ where: { paymentId }, select: { chargedMinor: true } });
        const expected = attempt?.chargedMinor ?? pay.amountMinor;
        const f = reconCaseFigures("UNSETTLED", 0, expected);
        const [number] = await reserveDocumentNumbers(tx, p.schoolId, "RECON_CASE", 1);
        const row = await tx.reconciliationCase.create({
          data: {
            schoolId: p.schoolId,
            number,
            type: "UNSETTLED",
            paymentId,
            reference: pay.reference,
            currency: pay.invoice.currency,
            expectedMinor: f.expectedMinor,
            actualMinor: f.actualMinor,
            differenceMinor: f.differenceMinor,
            reason: reconCaseReason("UNSETTLED", { reference: pay.reference ?? number, settled: formatMoney(0, pay.invoice.currency), expected: formatMoney(expected, pay.invoice.currency) }),
            openedById: p.userId,
            createdAt: new Date(),
          },
        });
        await this.audit.record(
          { actorId: p.userId, action: "fee.reconcile.case.opened", entity: "reconciliation_case", entityId: row.id, schoolId: p.schoolId, metadata: { number, type: "UNSETTLED", paymentId, expectedMinor: expected } },
          tx,
        );
        return (await this.toDtos(tx, [row]))[0];
      });
    } catch (err) {
      // Two presses at once: the second meets the one-live-case index. Same case.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
          const live = await tx.reconciliationCase.findFirst({ where: { type: "UNSETTLED", paymentId, status: { in: OPEN } } });
          if (!live) throw new ConflictException("A case for this payment was being opened at the same moment — refresh.");
          return (await this.toDtos(tx, [live]))[0];
        });
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Ownership and outcome
  // ---------------------------------------------------------------------------

  /** Give the case to somebody (or take it back to unowned with `null`). */
  async assign(p: Principal, id: string, assigneeId: string | null): Promise<ReconCaseDto> {
    this.assertFinance(p);
    const out = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.lockOpen(tx, id);
      if (assigneeId === null) {
        if (row.status === "OPEN") return { dto: (await this.toDtos(tx, [row]))[0], told: null };
        const after = await tx.reconciliationCase.update({ where: { id }, data: { status: "OPEN", assignedToId: null, assignedAt: null } });
        await this.audit.record({ actorId: p.userId, action: "fee.reconcile.case.unassigned", entity: "reconciliation_case", entityId: id, schoolId: p.schoolId, metadata: { number: row.number, from: row.assignedToId } }, tx);
        return { dto: (await this.toDtos(tx, [after]))[0], told: null };
      }
      // Work goes only to somebody STILL HERE who can do it.
      const who = await assertStillHere(tx, assigneeId, "Assignee");
      if (!(await holdersOf(tx, FEES_PERMISSIONS.FEE_RECONCILE_MANAGE)).includes(who.id)) {
        throw new BadRequestException(`${who.name} cannot work reconciliation cases (fee.reconcile.manage) — pick somebody from the list.`);
      }
      if (row.assignedToId === who.id) return { dto: (await this.toDtos(tx, [row]))[0], told: null };
      const after = await tx.reconciliationCase.update({ where: { id }, data: { status: "ASSIGNED", assignedToId: who.id, assignedAt: new Date() } });
      await this.audit.record({ actorId: p.userId, action: "fee.reconcile.case.assigned", entity: "reconciliation_case", entityId: id, schoolId: p.schoolId, metadata: { number: row.number, to: who.id, from: row.assignedToId } }, tx);
      return { dto: (await this.toDtos(tx, [after]))[0], told: who.id === p.userId ? null : { id: who.id, number: row.number, reason: row.reason } };
    });
    if (out.told) {
      try {
        await this.notifications.enqueueMany(this.ctx(p), [out.told.id], {
          type: "FINANCE_EXCEPTION",
          title: `Reconciliation case ${out.told.number} is yours`,
          body: `${out.told.reason} Open it under Fees → Reconciliation.`,
          data: { caseId: id, number: out.told.number },
        });
      } catch (err) {
        // Best-effort: a notification failure never undoes an assignment.
        this.logger.error(`Assignment notification failed for ${out.told.number}: ${String(err)}`);
      }
    }
    return out.dto;
  }

  /** A person closes the case, saying what it was. */
  async resolve(p: Principal, id: string, resolution: string, note: string): Promise<ReconCaseDto> {
    this.assertFinance(p);
    if (!(RECON_RESOLUTIONS as readonly string[]).includes(resolution)) {
      throw new BadRequestException(`A case is closed as ${RECON_RESOLUTIONS.join(", ").toLowerCase()} — or written off by two fee approvers.`);
    }
    const text = (note ?? "").trim();
    if (text.length < 5) throw new BadRequestException("Say what it was — the note is the record of how this case ended.");
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.lockOpen(tx, id);
      if (row.writeOffRequestId) {
        throw new ConflictException(`A decision on ${row.number} is awaiting a fee approver — it is decided there (Approvals). Ask them to reject it first if it is not needed.`);
      }
      if (reconCaseIsShortfall(row.type, row.expectedMinor, row.actualMinor)) {
        throw new BadRequestException(
          `${row.number} is ${formatMoney(row.differenceMinor, row.currency)} the school has not received, so closing it is decided by a different fee approver — send it for approval with how it ended.`,
        );
      }
      const after = await tx.reconciliationCase.update({
        where: { id },
        data: { status: "RESOLVED", resolution: resolution as ReconResolution, resolutionNote: text.slice(0, 1000), resolvedById: p.userId, resolvedAt: new Date() },
      });
      await this.audit.record({ actorId: p.userId, action: "fee.reconcile.case.resolved", entity: "reconciliation_case", entityId: id, schoolId: p.schoolId, metadata: { number: row.number, resolution, note: text.slice(0, 500) } }, tx);
      return (await this.toDtos(tx, [after]))[0];
    });
  }

  /** Ask a DIFFERENT fee approver to write the case off — or, with a
   *  `resolution`, to close a shortfall case that way. */
  async requestWriteOff(p: Principal, id: string, note: string, resolution: ReconResolution | null = null): Promise<{ pendingApproval: true; requestId: string }> {
    this.assertFinance(p);
    const text = (note ?? "").trim();
    if (text.length < 5) {
      throw new BadRequestException(resolution ? "Say what it was — the approver decides on it." : "Say why this cannot be recovered or explained — the approver decides on it.");
    }
    const payload = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.lockOpen(tx, id);
      if (row.writeOffRequestId) throw new ConflictException(`A decision on ${row.number} is already awaiting a fee approver.`);
      if (resolution && !reconCaseIsShortfall(row.type, row.expectedMinor, row.actualMinor)) {
        throw new BadRequestException(`${row.number} is not money the school is short of — close it yourself.`);
      }
      if (!(await hasSecondApprover(tx, FEES_PERMISSIONS.FEE_APPROVE, [p.userId]))) {
        throw new BadRequestException(noSecondApproverMessage("Writing off a reconciliation case", FEES_PERMISSIONS.FEE_APPROVE));
      }
      const money = formatMoney(row.differenceMinor, row.currency);
      const pl: ReconWriteOffPayload = {
        caseId: row.id,
        number: row.number,
        differenceMinor: row.differenceMinor,
        currency: row.currency,
        note: text.slice(0, 500),
        summary: resolution
          ? `Close reconciliation case ${row.number} as "${RECON_RESOLUTION_LABELS[resolution]}" (${money} the school has not received). ${row.reason} What it was: ${text.slice(0, 300)}`
          : `Write off reconciliation case ${row.number} (${money} at issue). ${row.reason} Why it cannot be recovered: ${text.slice(0, 300)}`,
        ...(resolution ? { resolution } : {}),
      };
      await this.audit.record({ actorId: p.userId, action: "fee.reconcile.case.writeoff_requested", entity: "reconciliation_case", entityId: id, schoolId: p.schoolId, metadata: { number: row.number, differenceMinor: row.differenceMinor, currency: row.currency, note: pl.note } }, tx);
      return pl;
    });
    const req = (await this.workflow.createRequest(p, {
      type: "RECON_WRITE_OFF",
      title: `${payload.resolution ? "Close" : "Write off"} ${payload.number} — ${formatMoney(payload.differenceMinor, payload.currency)}`,
      // `summary` is the ONE payload field the Approvals inbox renders.
      payload: { ...payload, summary: payload.summary },
      stages: [...RECON_WRITE_OFF_CHAIN],
    })) as { id: string };
    await this.workflow.submit(p, req.id);
    // Two requests at once both pass the check above; only one is recorded.
    const claimed = await this.db.runAsTenant(this.ctx(p), (tx) =>
      tx.reconciliationCase.updateMany({ where: { id, status: { in: OPEN }, writeOffRequestId: null }, data: { writeOffRequestId: req.id } }),
    );
    if (claimed.count === 0) this.logger.warn(`write-off request ${req.id} for ${payload.number} was not recorded on the case (another was, or it closed) — its approval will be refused`);
    return { pendingApproval: true, requestId: req.id };
  }

  /**
   * A SETTLEMENT FILE covers card payments whose "not yet settled" cases are open.
   * One person imported it, so it does not close them: they wait, linked to ONE
   * request, for a DIFFERENT fee approver to confirm the file — or reject it, and
   * the cases go back to work. A forged line would otherwise hide money that
   * never arrived behind a closed case and a matched settlement. Called after the
   * import commits; returns what it did, so the importer is TOLD rather than left
   * to find the cases still open.
   */
  async requestSettlementConfirmation(
    p: Principal,
    input: { settlementId: string; caseIds: string[]; source: string },
  ): Promise<{ awaiting: number; requestId: string | null; reason: string | null }> {
    const ids = [...new Set(input.caseIds)];
    if (ids.length === 0) return { awaiting: 0, requestId: null, reason: null };
    const prepared = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      if (!(await hasSecondApprover(tx, FEES_PERMISSIONS.FEE_APPROVE, [p.userId]))) return null;
      const rows = await tx.reconciliationCase.findMany({
        where: { id: { in: ids }, status: { in: OPEN }, writeOffRequestId: null },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true, number: true, differenceMinor: true, currency: true },
      });
      if (rows.length === 0) return { rows };
      // Per currency: never one figure across currencies.
      const byCur = new Map<string, number>();
      for (const r of rows) byCur.set(r.currency, (byCur.get(r.currency) ?? 0) + r.differenceMinor);
      const money = [...byCur].map(([c, n]) => formatMoney(n, c)).join(" + ");
      const named = rows.slice(0, 8).map((r) => r.number).join(", ") + (rows.length > 8 ? `, +${rows.length - 8} more` : "");
      return { rows, money, named };
    });
    if (prepared === null) {
      return {
        awaiting: 0,
        requestId: null,
        reason: noSecondApproverMessage("Closing not-yet-settled cases from a settlement file", FEES_PERMISSIONS.FEE_APPROVE),
      };
    }
    if (prepared.rows.length === 0) return { awaiting: 0, requestId: null, reason: null };
    const summary =
      `A settlement file (${input.source}) says ${prepared.rows.length} card payment(s) the provider had not been seen to settle were settled — ` +
      `${prepared.money} in all (${prepared.named}). Confirm the file is genuine and their cases close as matched; reject it and they stay open.`;
    const req = (await this.workflow.createRequest(p, {
      type: "RECON_SETTLEMENT_CONFIRM",
      title: `Confirm a settlement file — ${prepared.rows.length} payment(s), ${prepared.money}`,
      // The cases are found by their LINK to this request, not listed here: a
      // large file's thousands of ids would ride in a row every inbox reads.
      payload: { settlementId: input.settlementId, cases: prepared.rows.length, summary },
      stages: [...RECON_WRITE_OFF_CHAIN],
    })) as { id: string };
    await this.workflow.submit(p, req.id);
    // Linked only while still unclaimed: a write-off raised meanwhile keeps its own.
    const linked = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const r = await tx.reconciliationCase.updateMany({
        where: { id: { in: prepared.rows.map((x) => x.id) }, status: { in: OPEN }, writeOffRequestId: null },
        data: { writeOffRequestId: req.id },
      });
      await this.audit.record(
        { actorId: p.userId, action: "fee.reconcile.settlement_confirm_requested", entity: "settlement", entityId: input.settlementId, schoolId: p.schoolId, metadata: { workflowRequestId: req.id, cases: r.count } },
        tx,
      );
      return r.count;
    });
    return { awaiting: linked, requestId: req.id, reason: null };
  }

  /** The second fee approver's word on a settlement file, in the approval's transaction. */
  private async applySettlementConfirmation(tx: TenantTx, req: FinalizedRequest): Promise<void> {
    // Every case linked to this request when it was raised (and still linked):
    // a case closed or written off another way meanwhile has lost the link.
    const ids = (await tx.reconciliationCase.findMany({ where: { writeOffRequestId: req.id }, select: { id: true } })).map((r) => r.id);
    if (ids.length === 0) return;
    const deciderId = (await this.lastDecider(tx, req.id)) ?? req.initiatorId;
    if (req.state === "APPROVED") {
      // Closed only where the file STILL covers the payment: a line re-matched
      // away since, or a case closed another way, is not closed by this.
      const closed = await tx.$executeRaw`
        UPDATE reconciliation_case c
           SET status = 'RESOLVED', resolution = 'MATCHED', "resolvedById" = ${deciderId}::uuid, "resolvedAt" = now(),
               "resolutionNote" = 'A settlement file covers this payment — confirmed by a second fee approver.', "writeOffRequestId" = NULL
         WHERE c.id = ANY(${ids}::uuid[]) AND c."writeOffRequestId" = ${req.id}::uuid AND c.status IN ('OPEN','ASSIGNED')
           AND EXISTS (SELECT 1 FROM settlement_transaction t WHERE t."matchedPaymentId" = c."paymentId" AND t."matchStatus" = 'MATCHED')`;
      await tx.reconciliationCase.updateMany({ where: { id: { in: ids }, writeOffRequestId: req.id }, data: { writeOffRequestId: null } });
      await this.audit.record(
        { actorId: deciderId, action: "fee.reconcile.settlement_confirmed", entity: "workflow_request", entityId: req.id, schoolId: req.schoolId, metadata: { requestedById: req.initiatorId, closed, of: ids.length } },
        tx,
      );
      return;
    }
    if (req.state === "REJECTED") {
      await tx.reconciliationCase.updateMany({ where: { id: { in: ids }, writeOffRequestId: req.id }, data: { writeOffRequestId: null } });
      await this.audit.record(
        { actorId: deciderId, action: "fee.reconcile.settlement_rejected", entity: "workflow_request", entityId: req.id, schoolId: req.schoolId, metadata: { requestedById: req.initiatorId, cases: ids.length } },
        tx,
      );
    }
  }

  /** The write-off decision, in the approval's own transaction. */
  private async applyWriteOff(tx: TenantTx, req: FinalizedRequest): Promise<void> {
    const pl = req.payload as ReconWriteOffPayload;
    await tx.$executeRaw`SELECT id FROM reconciliation_case WHERE id = ${pl.caseId}::uuid FOR UPDATE`;
    const row = await tx.reconciliationCase.findFirst({ where: { id: pl.caseId } });
    if (!row) throw new BadRequestException("That case no longer exists — nothing was changed.");
    const live = OPEN.includes(row.status) && row.writeOffRequestId === req.id;
    if (req.state === "REJECTED") {
      if (live) await tx.reconciliationCase.update({ where: { id: row.id }, data: { writeOffRequestId: null } });
      await this.audit.record({ actorId: (await this.lastDecider(tx, req.id)) ?? req.initiatorId, action: "fee.reconcile.case.writeoff_rejected", entity: "reconciliation_case", entityId: row.id, schoolId: req.schoolId, metadata: { number: row.number, workflowRequestId: req.id } }, tx);
      return;
    }
    if (req.state !== "APPROVED") return;
    if (!live) {
      throw new BadRequestException(
        OPEN.includes(row.status)
          ? `This is not the write-off ${row.number} is waiting on — reject it.`
          : `${row.number} was closed (${(row.resolution ?? row.status).toLowerCase().replace(/_/g, " ")}) while this waited — there is nothing to write off. Reject it.`,
      );
    }
    const approverId = (await this.lastDecider(tx, req.id)) ?? req.initiatorId;
    if (pl.resolution) {
      // A shortfall closed the way the requester said, on a second person's word.
      await tx.reconciliationCase.update({
        where: { id: row.id },
        data: { status: "RESOLVED", resolution: pl.resolution, resolutionNote: pl.note, resolvedById: approverId, resolvedAt: new Date(), writeOffRequestId: null },
      });
      await this.audit.record(
        { actorId: approverId, action: "fee.reconcile.case.resolved", entity: "reconciliation_case", entityId: row.id, schoolId: req.schoolId, metadata: { number: row.number, resolution: pl.resolution, workflowRequestId: req.id, requestedById: req.initiatorId, differenceMinor: row.differenceMinor, currency: row.currency } },
        tx,
      );
      return;
    }
    await tx.reconciliationCase.update({
      where: { id: row.id },
      data: { status: "WRITTEN_OFF", resolution: "WRITTEN_OFF", resolutionNote: pl.note, resolvedById: approverId, resolvedAt: new Date() },
    });
    await this.audit.record(
      { actorId: approverId, action: "fee.reconcile.case.written_off", entity: "reconciliation_case", entityId: row.id, schoolId: req.schoolId, metadata: { number: row.number, workflowRequestId: req.id, requestedById: req.initiatorId, differenceMinor: row.differenceMinor, currency: row.currency } },
      tx,
    );
  }

  private async lastDecider(tx: TenantTx, requestId: string): Promise<string | null> {
    const row = await tx.workflowRequest.findFirst({ where: { id: requestId }, select: { approvals: true } });
    const approvals = (row?.approvals as Array<{ approverId: string }> | null) ?? [];
    return approvals.at(-1)?.approverId ?? null;
  }

  /** The case, locked, and still somebody's work — or a refusal that says why. */
  private async lockOpen(tx: TenantTx, id: string): Promise<CaseRow> {
    await tx.$executeRaw`SELECT id FROM reconciliation_case WHERE id = ${id}::uuid FOR UPDATE`;
    const row = await tx.reconciliationCase.findFirst({ where: { id } });
    if (!row) throw new NotFoundException("Case not found");
    if (!OPEN.includes(row.status)) {
      throw new ConflictException(`${row.number} is closed (${(row.resolution ?? row.status).toLowerCase().replace(/_/g, " ")}) — a closed case is the record and does not change.`);
    }
    return row;
  }

  // ---------------------------------------------------------------------------
  // DTOs — a few batched reads for a whole page, never a query per row
  // ---------------------------------------------------------------------------

  private async toDtos(tx: TenantTx, rows: CaseRow[]): Promise<ReconCaseDto[]> {
    if (rows.length === 0) return [];
    const lineIds = rows.map((r) => r.settlementTransactionId).filter((x): x is string => Boolean(x));
    const paymentIds = rows.map((r) => r.paymentId).filter((x): x is string => Boolean(x));
    const [lines, payments] = await Promise.all([
      lineIds.length
        ? tx.settlementTransaction.findMany({ where: { id: { in: lineIds } }, select: { id: true, settlementId: true, settlement: { select: { settledOn: true } } } })
        : Promise.resolve([]),
      paymentIds.length
        ? tx.payment.findMany({ where: { id: { in: paymentIds } }, select: { id: true, invoice: { select: { reference: true, studentId: true } } } })
        : Promise.resolve([]),
    ]);
    const lineOf = new Map(lines.map((l) => [l.id, l]));
    const payOf = new Map(payments.map((x) => [x.id, x]));
    const people = [...new Set([...rows.flatMap((r) => [r.assignedToId, r.resolvedById]), ...payments.map((x) => x.invoice.studentId)].filter((x): x is string => Boolean(x)))];
    const users = people.length ? await tx.user.findMany({ where: { id: { in: people } }, select: { id: true, name: true } }) : [];
    const nameOf = new Map(users.map((u) => [u.id, u.name]));
    const n = (id: string | null) => (id ? (nameOf.get(id) ?? null) : null);
    const now = Date.now();
    return rows.map((r) => {
      const line = r.settlementTransactionId ? lineOf.get(r.settlementTransactionId) : undefined;
      const pay = r.paymentId ? payOf.get(r.paymentId) : undefined;
      return {
        id: r.id,
        number: r.number,
        type: r.type,
        status: r.status,
        currency: r.currency,
        expectedMinor: r.expectedMinor,
        actualMinor: r.actualMinor,
        differenceMinor: r.differenceMinor,
        reason: r.reason,
        reference: r.reference,
        settlementId: line?.settlementId ?? null,
        settledOn: line?.settlement.settledOn ?? null,
        paymentId: r.paymentId,
        invoiceReference: pay?.invoice.reference ?? null,
        studentName: pay ? n(pay.invoice.studentId) : null,
        assignedToId: r.assignedToId,
        assignedToName: n(r.assignedToId),
        assignedAt: r.assignedAt,
        resolution: r.resolution,
        resolutionNote: r.resolutionNote,
        resolvedByName: n(r.resolvedById),
        resolvedAt: r.resolvedAt,
        writeOffPending: OPEN.includes(r.status) && r.writeOffRequestId !== null,
        closeNeedsApprover: reconCaseIsShortfall(r.type, r.expectedMinor, r.actualMinor),
        writeOffRequestId: r.writeOffRequestId,
        ageDays: Math.max(0, Math.floor(((r.resolvedAt?.getTime() ?? now) - r.createdAt.getTime()) / DAY_MS)),
        createdAt: r.createdAt,
      };
    });
  }
}
