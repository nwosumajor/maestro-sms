// =============================================================================
// MoneyControlService — the school's money CONTROLS change by two people
// =============================================================================
// Security findings F9 and F21 (Claude Security scan 2026-10-14, MEDIUM).
//
//   F9  PUT /fees/late-fee-config let any fee.manage holder (accountant,
//       junior_admin — the very "maker" roles the rule controls) raise the
//       payment-approval threshold, switching off the second signature on
//       their own payments.
//   F21 PUT /fees/settlement let one fee.manage holder point every parent card
//       charge at a bank account of their choosing, with no second person and
//       nobody told.
//
// Both now go through a MONEY_CONTROL_CHANGE workflow request (systemOnly),
// approved by a DIFFERENT fee approver (`fee.approve`, non-elevatable), and are
// applied by the finalized hook inside the approval's own transaction — so an
// approval that cannot be applied (the bank rejects the account) is not an
// approval. Every change, applied or merely requested, is announced to the fee
// approvers. Lowering the threshold TIGHTENS the control and applies at once.
// =============================================================================

import { BadRequestException, ForbiddenException, Inject, Injectable, Logger, ServiceUnavailableException } from "@nestjs/common";
import {
  FEES_PERMISSIONS,
  MONEY_CONTROL_CHAIN,
  effectivePaymentApprovalThresholdMinor,
  formatMoney,
  type PendingMoneyControlDto,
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
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import { PaystackService } from "../payments/paystack.service";
import { SchoolRegionService } from "../foundation/school-region.service";
import { decryptField, encryptField, encryptionEnabled } from "../foundation/field-crypto";
import { hasSecondApprover, noSecondApproverMessage } from "../common/approvers";
import { randomUUID } from "node:crypto";
import { SYSTEM_ACTOR_ID } from "../billing/billing.constants";

import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
type ThresholdPayload = {
  change: "THRESHOLD";
  fromMinor: number | null;
  toMinor: number | null;
  currency: string;
  summary: string;
};
type SettlementPayload = {
  change: "SETTLEMENT";
  bankCode: string;
  /** Field-encrypted under the school's key: the full number is needed once,
   *  to create the subaccount on approval, and is never stored in clear. */
  accountNumberEnc: string;
  accountLast4: string;
  accountName: string;
  summary: string;
};
type MoneyControlPayload = ThresholdPayload | SettlementPayload;

export type MoneyControlOutcome = { applied: true } | { pendingApproval: true; requestId: string };

/** The one write the app role may make to a school's money control — scoped
 *  by the database to the school the transaction is for. */
async function setSchoolPaymentApprovalThresholdInTx(tx: TenantTx, schoolId: string, toMinor: number | null): Promise<void> {
  await tx.$executeRaw`SELECT set_school_payment_approval_threshold(${schoolId}::uuid, ${toMinor}::integer)`;
}

@Injectable()
export class MoneyControlService {
  private readonly logger = new Logger("MoneyControl");

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly workflow: WorkflowService,
    hooks: WorkflowHooksService,
    private readonly notifications: NotificationService,
    private readonly privileged: PrivilegedDatabaseService,
    private readonly paystack: PaystackService,
    private readonly region: SchoolRegionService,
  ) {
    // Applied IN the approval's transaction: if it cannot be applied, the
    // approval rolls back and the approver is told why.
    hooks.onFinalized(async (tx, req) => {
      if (req.type !== "MONEY_CONTROL_CHANGE" || req.state !== "APPROVED") return;
      await this.apply(tx, req);
    });
    // Announced only once the decision is real.
    hooks.onCommitted(async (req) => {
      if (req.type !== "MONEY_CONTROL_CHANGE") return;
      const pl = req.payload as MoneyControlPayload;
      // A settlement change is APPLIED here, after the approval has committed —
      // never inside it (see `recordSettlementChange`). Failures are kept on the
      // change and retried; they never undo the approval.
      if (pl.change === "SETTLEMENT" && req.state === "APPROVED") {
        const row = await this.db.runAsTenant({ schoolId: req.schoolId, userId: SYSTEM_ACTOR_ID }, (tx) =>
          tx.schoolSettlementAccount.findFirst({ where: { workflowRequestId: req.id }, select: { id: true } }),
        );
        if (row) await this.applySettlementChange(req.schoolId, row.id).catch((e) => this.logger.error(`settlement change ${row.id}: ${(e as Error).message}`));
        return;
      }
      await this.announce(
        { schoolId: req.schoolId, userId: req.initiatorId },
        req.state === "APPROVED" ? `Approved and applied: ${pl.summary}` : `Rejected: ${pl.summary}`,
        req.id,
        [],
      );
    });
  }

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  private client() {
    const c = this.privileged.client;
    if (!c) throw new ServiceUnavailableException("Changing money controls requires the privileged database configuration");
    return c;
  }

  /**
   * Change the payment-approval threshold. Only a fee approver may — it is the
   * rule about THEIR signature. Lowering (or anything that does not raise the
   * EFFECTIVE figure) applies now; raising waits for a second fee approver.
   */
  async changeApprovalThreshold(p: Principal, toMinor: number | null): Promise<MoneyControlOutcome> {
    if (!p.permissions.includes(FEES_PERMISSIONS.FEE_APPROVE)) {
      throw new ForbiddenException(
        "Only a fee approver (principal or school admin) can change the payment-approval threshold — it decides which payments need their signature",
      );
    }
    // The app role may READ the registry; it writes this one column only
    // through `set_school_payment_approval_threshold` (migration 20270704000000).
    const school = await this.db.runAsTenantReadOnly(this.ctx(p), (tx) =>
      tx.school.findFirst({ where: { id: p.schoolId }, select: { paymentApprovalThresholdMinor: true } }),
    );
    const { currency } = await this.region.forSchool(p.schoolId);
    const fromMinor = school?.paymentApprovalThresholdMinor ?? null;
    const before = effectivePaymentApprovalThresholdMinor({ configuredMinor: fromMinor, currency });
    const after = effectivePaymentApprovalThresholdMinor({ configuredMinor: toMinor, currency });
    const describe = (m: number | null) => (m === null ? "the default" : formatMoney(m, currency));
    const summary = `Payment-approval threshold: ${describe(fromMinor)} → ${describe(toMinor)} (payments at or above it need a second signature)`;

    if (after <= before) {
      // The change and its audit row commit together, or neither does.
      await this.db.runAsTenant(this.ctx(p), async (tx) => {
        await setSchoolPaymentApprovalThresholdInTx(tx, p.schoolId, toMinor);
        await this.audit.record(
          { actorId: p.userId, action: "fee.money_control.threshold.lowered", entity: "school", entityId: p.schoolId, schoolId: p.schoolId, metadata: { fromMinor, toMinor, currency } },
          tx,
        );
      });
      await this.announce(this.ctx(p), `Changed: ${summary}`, null, [p.userId]);
      return { applied: true };
    }
    return this.raise(p, { change: "THRESHOLD", fromMinor, toMinor, currency, summary }, `Raise the payment-approval threshold to ${describe(toMinor)}`);
  }

  /** Request a new SETTLEMENT bank account (already verified with the bank and
   *  confirmed by name by the caller). Applied only once a different fee
   *  approver agrees. */
  async requestSettlement(
    p: Principal,
    input: { bankCode: string; accountNumber: string; accountName: string; bankLabel: string | null },
  ): Promise<MoneyControlOutcome> {
    // FAIL CLOSED: the pending request must hold the full number ENCRYPTED.
    // `encryptField` passes text straight through when no key is configured,
    // which would park a bank account number in clear in a workflow payload —
    // found by CI, which runs with no DATA_ENCRYPTION_KEY.
    if (!encryptionEnabled()) {
      throw new ServiceUnavailableException(
        "Changing the settlement account needs field encryption configured on this deployment (DATA_ENCRYPTION_KEY)",
      );
    }
    const last4 = input.accountNumber.slice(-4);
    const summary = `Fee settlement account → ${input.accountName}, ${input.bankLabel ?? `bank ${input.bankCode}`} ••••${last4} (every online fee payment will be paid into it)`;
    return this.raise(
      p,
      {
        change: "SETTLEMENT",
        bankCode: input.bankCode,
        accountNumberEnc: encryptField(input.accountNumber, p.schoolId),
        accountLast4: last4,
        accountName: input.accountName,
        summary,
      },
      `Change the fee settlement account to ${input.accountName} ••••${last4}`,
    );
  }

  /** The pending request of this kind, if any — for the card it would change. */
  async pending(p: Principal, change: MoneyControlPayload["change"]): Promise<PendingMoneyControlDto | null> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const req = await tx.workflowRequest.findFirst({
        where: { type: "MONEY_CONTROL_CHANGE", state: "PENDING_REVIEW", payload: { path: ["change"], equals: change } },
        orderBy: { createdAt: "desc" },
        select: { id: true, payload: true, initiatorId: true, createdAt: true },
      });
      if (!req) return null;
      const who = await tx.user.findFirst({ where: { id: req.initiatorId }, select: { name: true } });
      return {
        requestId: req.id,
        summary: (req.payload as { summary?: string } | null)?.summary ?? "",
        requestedById: req.initiatorId,
        requestedByName: who?.name ?? null,
        requestedAt: req.createdAt,
      };
    });
  }

  private async raise(p: Principal, payload: MoneyControlPayload, title: string): Promise<MoneyControlOutcome> {
    if (payload.change === "SETTLEMENT") {
      const applying = await this.db.runAsTenant(this.ctx(p), (tx) =>
        tx.schoolSettlementAccount.findFirst({ where: { status: { in: ["PENDING", "FAILED"] } }, select: { id: true } }),
      );
      if (applying) {
        throw new BadRequestException(
          "The last approved settlement account is still being applied to the payment provider. Retry it from this card, or wait for it to finish, before asking for another.",
        );
      }
    }
    // One at a time: a second request beside a pending one would let whichever
    // is approved LAST win, and nobody approving either would know about the other.
    if (await this.pending(p, payload.change)) {
      throw new BadRequestException(
        "A change of this kind is already waiting for approval — it must be approved or rejected (under Approvals) before another is requested",
      );
    }
    const canBeDecided = await this.db.runAsTenant(this.ctx(p), (tx) =>
      hasSecondApprover(tx, FEES_PERMISSIONS.FEE_APPROVE, [p.userId]),
    );
    if (!canBeDecided) {
      throw new BadRequestException(noSecondApproverMessage("A money-control change", FEES_PERMISSIONS.FEE_APPROVE));
    }
    const req = (await this.workflow.createRequest(p, {
      type: "MONEY_CONTROL_CHANGE",
      title,
      // `summary` is the ONE payload field the Approvals inbox renders — the
      // sentence the second signature is given on. Named here, explicitly.
      payload: { ...payload, summary: payload.summary },
      stages: [...MONEY_CONTROL_CHAIN],
    })) as { id: string };
    await this.workflow.submit(p, req.id);
    await this.db.runAsTenant(this.ctx(p), (tx) =>
      this.audit.record(
        {
          actorId: p.userId,
          action: `fee.money_control.${payload.change.toLowerCase()}.requested`,
          entity: "workflow_request",
          entityId: req.id,
          schoolId: p.schoolId,
          // Never the account number — the last four, as the settlement record keeps.
          metadata: payload.change === "SETTLEMENT" ? { bankCode: payload.bankCode, accountLast4: payload.accountLast4 } : { fromMinor: payload.fromMinor, toMinor: payload.toMinor, currency: payload.currency },
        },
        tx,
      ),
    );
    await this.announce(this.ctx(p), `Waiting for your approval: ${payload.summary}`, req.id, [p.userId]);
    return { pendingApproval: true, requestId: req.id };
  }

  /** The finalized hook's work, in the approval's transaction. */
  private async apply(tx: TenantTx, req: FinalizedRequest): Promise<void> {
    const pl = req.payload as MoneyControlPayload;
    if (pl.change === "THRESHOLD") {
      // IN the approval's transaction: the approval and the new figure commit
      // together. It went through the privileged client, which commits on its
      // own — an approval that rolled back still moved the control.
      await setSchoolPaymentApprovalThresholdInTx(tx, req.schoolId, pl.toMinor);
    } else {
      // RECORDED here, APPLIED after the approval commits. This used to call
      // Paystack inside the approval's transaction and write the school's new
      // code through the privileged client, which commits on its own: an
      // external call cannot be rolled back, so a failure after it left the
      // school on the new account with the approval "pending" — and approving
      // again created a second subaccount. Now the approval and this row commit
      // together, or neither does.
      await tx.schoolSettlementAccount.create({
        data: {
          id: randomUUID(),
          schoolId: req.schoolId,
          workflowRequestId: req.id,
          status: "PENDING",
          bankCode: pl.bankCode,
          accountLast4: pl.accountLast4,
          accountName: pl.accountName,
          accountNumberEnc: pl.accountNumberEnc,
        },
      });
    }
    await this.audit.record(
      {
        actorId: req.initiatorId,
        action: pl.change === "THRESHOLD" ? "fee.money_control.threshold.applied" : "fee.settlement.approved",
        entity: "school",
        entityId: req.schoolId,
        schoolId: req.schoolId,
        metadata:
          pl.change === "THRESHOLD"
            ? { workflowRequestId: req.id, fromMinor: pl.fromMinor, toMinor: pl.toMinor, currency: pl.currency }
            : { workflowRequestId: req.id, bankCode: pl.bankCode, accountLast4: pl.accountLast4 },
      },
      tx,
    );
  }

  // ---------------------------------------------------------------------------
  // Applying an approved settlement account to the provider
  // ---------------------------------------------------------------------------

  /**
   * Apply ONE approved change to Paystack, idempotently. Called after the
   * approval commits, by the retry sweep, and by the school's Retry button —
   * a CLAIM (a two-minute lease) makes sure only one of them calls the provider.
   *
   *   - The school already has a subaccount: it is UPDATED in place, so its code
   *     — and every settlement and checkout that names it — stays the same.
   *   - It has none: one is CREATED with this change's id in its metadata. After
   *     an attempt whose answer was lost, the next one LOOKS for it first, so a
   *     retry never makes a second subaccount.
   *   - A definite NO is REJECTED (terminal, the school asks again); no answer is
   *     FAILED and retried. Neither ever undoes the approval.
   */
  @RunsPrivileged()
  async applySettlementChange(schoolId: string, changeId: string): Promise<"APPLIED" | "FAILED" | "REJECTED" | "SKIPPED"> {
    const ctx = { schoolId, userId: SYSTEM_ACTOR_ID };
    const now = new Date();
    const claimed = await this.db.runAsTenant(ctx, async (tx) => {
      const r = await tx.schoolSettlementAccount.updateMany({
        where: { id: changeId, status: { in: ["PENDING", "FAILED"] }, OR: [{ claimedUntil: null }, { claimedUntil: { lt: now } }] },
        data: { claimedUntil: new Date(now.getTime() + 2 * 60_000), applyAttempts: { increment: 1 } },
      });
      return r.count === 1 ? tx.schoolSettlementAccount.findFirst({ where: { id: changeId } }) : null;
    });
    if (!claimed || !claimed.accountNumberEnc) return "SKIPPED";
    if (!this.paystack.isConfigured()) {
      await this.releaseChange(ctx, changeId, "FAILED", "Online payments are not configured on this deployment");
      return "FAILED";
    }
    const client = this.client();
    const school = await client.school.findFirst({ where: { id: schoolId }, select: { name: true, paystackSubaccountCode: true } });
    const input = {
      businessName: school?.name ?? "School",
      bankCode: claimed.bankCode,
      accountNumber: decryptField(claimed.accountNumberEnc, schoolId),
      changeId,
    };
    let result: Awaited<ReturnType<PaystackService["createSubaccount"]>>;
    if (school?.paystackSubaccountCode) {
      result = await this.paystack.updateSubaccount(school.paystackSubaccountCode, input);
    } else {
      // An earlier attempt may have created it before its answer was lost.
      const found = claimed.applyAttempts > 1 ? await this.paystack.findSubaccountByChange(changeId) : "NONE";
      if (found === null) {
        await this.releaseChange(ctx, changeId, "FAILED", "Could not check with Paystack whether an earlier attempt already created the account — will try again");
        return "FAILED";
      }
      result = found !== "NONE" ? { outcome: "ACCEPTED", ...found } : await this.paystack.createSubaccount(input);
    }
    if (result.outcome !== "ACCEPTED") {
      const status = result.outcome === "REJECTED" ? "REJECTED" : "FAILED";
      await this.releaseChange(ctx, changeId, status, result.error);
      if (status === "REJECTED") {
        await this.announce(ctx, `Settlement account NOT changed — ${result.error}. Nothing moved; ask for the change again with the right details.`, claimed.workflowRequestId, []);
      }
      return status;
    }
    const applied = result;
    // The registry (global, privileged), then the history (the school's own rows).
    await client.school.update({
      where: { id: schoolId },
      data: {
        paystackSubaccountCode: applied.subaccountCode,
        settlementBankCode: claimed.bankCode,
        settlementBankName: applied.bankName || null,
        settlementAccountLast4: claimed.accountLast4,
      },
    });
    await this.db.runAsTenant(ctx, async (tx) => {
      await tx.schoolSettlementAccount.updateMany({ where: { status: "APPLIED", id: { not: changeId } }, data: { status: "SUPERSEDED" } });
      await tx.schoolSettlementAccount.update({
        where: { id: changeId },
        data: {
          status: "APPLIED",
          subaccountCode: applied.subaccountCode,
          bankName: applied.bankName || null,
          appliedAt: new Date(),
          accountNumberEnc: null,
          lastError: null,
          claimedUntil: null,
        },
      });
      await this.audit.record(
        {
          actorId: SYSTEM_ACTOR_ID,
          action: "fee.settlement.set",
          entity: "school",
          entityId: schoolId,
          schoolId,
          metadata: { changeId, workflowRequestId: claimed.workflowRequestId, bankCode: claimed.bankCode, accountLast4: claimed.accountLast4, subaccountCode: applied.subaccountCode, updatedInPlace: Boolean(school?.paystackSubaccountCode), attempts: claimed.applyAttempts },
        },
        tx,
      );
    });
    return "APPLIED";
  }

  private async releaseChange(ctx: TenantContext, changeId: string, status: "FAILED" | "REJECTED", error: string): Promise<void> {
    await this.db.runAsTenant(ctx, async (tx) => {
      await tx.schoolSettlementAccount.update({
        where: { id: changeId },
        data: { status, lastError: error.slice(0, 500), claimedUntil: null, ...(status === "REJECTED" ? { accountNumberEnc: null } : {}) },
      });
      await this.audit.record(
        { actorId: SYSTEM_ACTOR_ID, action: `fee.settlement.apply_${status.toLowerCase()}`, entity: "school", entityId: ctx.schoolId, schoolId: ctx.schoolId, metadata: { changeId, error: error.slice(0, 300) } },
        tx,
      );
    });
  }

  /** The school's own Retry button: its change still being applied, now. */
  @RunsPrivileged()
  async retrySettlementChange(p: Principal): Promise<{ outcome: string }> {
    const row = await this.db.runAsTenant(this.ctx(p), (tx) =>
      tx.schoolSettlementAccount.findFirst({ where: { status: { in: ["PENDING", "FAILED"] } }, select: { id: true } }),
    );
    if (!row) throw new BadRequestException("There is no settlement change waiting to be applied.");
    return { outcome: await this.applySettlementChange(p.schoolId, row.id) };
  }

  /**
   * The retry sweep: every change still PENDING or FAILED, oldest first, across
   * the fleet. A change is applied once its approval commits, so this only finds
   * the ones whose provider call did not land. One school's failure does not end
   * the run — it is counted and named.
   */
  @RunsPrivileged({ timeoutMs: 600_000 })
  async recoverSettlementChanges(trigger: "SCHEDULED" | "MANUAL"): Promise<{ scanned: number; applied: number; rejected: number; stillFailing: number; failed: number; backlog?: number }> {
    const result: { scanned: number; applied: number; rejected: number; stillFailing: number; failed: number; backlog?: number } = { scanned: 0, applied: 0, rejected: 0, stillFailing: 0, failed: 0 };
    const client = this.privileged.client;
    if (!client) {
      if (trigger === "SCHEDULED") this.logger.log("settlement-change recovery skipped (no privileged client)");
      return result;
    }
    const due = { status: { in: ["PENDING", "FAILED"] }, updatedAt: { lt: new Date(Date.now() - 2 * 60_000) } };
    const rows = await client.schoolSettlementAccount.findMany({ where: due, orderBy: [{ updatedAt: "asc" }, { id: "asc" }], take: 200, select: { id: true, schoolId: true } });
    result.scanned = rows.length;
    if (rows.length === 200) result.backlog = Math.max(0, (await client.schoolSettlementAccount.count({ where: due })) - rows.length);
    for (const r of rows) {
      try {
        const outcome = await this.applySettlementChange(r.schoolId, r.id);
        if (outcome === "APPLIED") result.applied++;
        else if (outcome === "REJECTED") result.rejected++;
        else if (outcome === "FAILED") result.stillFailing++;
      } catch (err) {
        result.failed++;
        this.logger.error(`settlement-change recovery: ${r.id} (school ${r.schoolId}) — ${(err as Error).message}`);
      }
    }
    return result;
  }

  /** Tell every fee approver (and nobody listed in `exclude`). */
  private async announce(actor: TenantContext, title: string, requestId: string | null, exclude: string[]): Promise<void> {
    try {
      await this.notifications.notifyPermissionHolders(
        actor,
        FEES_PERMISSIONS.FEE_APPROVE,
        {
          type: "WORKFLOW_UPDATE",
          title,
          body: "A change to the school's money controls. If you did not expect it, check Approvals and the audit log now.",
          data: requestId ? { workflowRequestId: requestId } : {},
          channels: ["EMAIL"],
        },
        { exclude },
      );
    } catch (e) {
      this.logger.warn(`money-control notice failed: ${(e as Error).message}`);
    }
  }
}
