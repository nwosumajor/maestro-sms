import { PAYMENT_CHANNELS, formatMoney } from "@sms/types";
import { FINANCE_OFFICE_ROLES, inFinanceReadScope } from "@sms/types";
// =============================================================================
// VirtualAccountsService — per-student dedicated NUBAN (bank-transfer fees)
// =============================================================================
// Bank transfer dominates Nigerian school-fee payment, and until now every
// transfer had to be hand-recorded by staff. A staff member provisions ONE
// Paystack dedicated account per student (gateway customer + NUBAN, stored in
// student_virtual_account); parents then pay by ordinary transfer and the
// gateway's charge.success webhook — which for dedicated accounts carries NO
// metadata, only the customer code — is mapped back here (privileged
// code->student lookup, the same cross-tenant posture as every webhook
// resolver) and credited to the student's OLDEST open invoice through the
// shared idempotent settlement path. A transfer with no open invoice alerts
// finance instead of guessing. Guardians are told the account details on
// provisioning. 503-disabled without gateway creds.
// =============================================================================

import { Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException,
  Optional,
} from "@nestjs/common";
import type { VirtualAccountDto } from "@sms/types";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
  type TenantTx,
} from "../integrity/integrity.foundation";
import { SYSTEM_ACTOR_ID } from "../billing/billing.constants";
import { NotificationService } from "../notifications/notification.service";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import { PaystackService, type PaystackEvent } from "../payments/paystack.service";
import { InvoiceSettlementService } from "./settlement.service";
import { PaymentPlansService } from "./payment-plans.service";
import { PaymentChannelService } from "../payments/payment-channel.service";

import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
type VaRow = {
  id: string;
  studentId: string;
  accountNumber: string;
  bankName: string;
  active: boolean;
  createdAt: Date;
};

@Injectable()
export class VirtualAccountsService {
  private readonly logger = new Logger("VirtualAccounts");

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly paystack: PaystackService,
    private readonly privileged: PrivilegedDatabaseService,
    private readonly notifications: NotificationService,
    private readonly settlement: InvoiceSettlementService,
    private readonly paymentPlans: PaymentPlansService,
    // LAST and @Optional deliberately — see the note in PaymentGatewayService.
    // Absent it FAILS OPEN: a missing switchboard must never stop a payment.
    @Optional() private readonly channels?: PaymentChannelService,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  private toDto(v: VaRow): VirtualAccountDto {
    return {
      studentId: v.studentId,
      accountNumber: v.accountNumber,
      bankName: v.bankName,
      active: v.active,
      createdAt: v.createdAt,
    };
  }

  /** Staff provisions a student's dedicated account (idempotent: an existing
   *  row is returned, never a second NUBAN). */
  async provision(p: Principal, studentId: string): Promise<VirtualAccountDto> {
    // Provisioning a NUBAN is what STARTS this rail for a pupil. Transfers that
    // arrive on an account provisioned earlier still settle through the shared
    // webhook path — that is deliberate and must stay so.
    await this.channels?.assertEnabled(PAYMENT_CHANNELS.BANK_TRANSFER);
    if (!this.paystack.isConfigured()) {
      throw new ServiceUnavailableException("Online payments are not configured");
    }
    const pre = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const student = await tx.user.findFirst({ where: { id: studentId }, select: { name: true, email: true } });
      if (!student) throw new NotFoundException("Student not found");
      const existing = await tx.studentVirtualAccount.findFirst({ where: { studentId } });
      const school = await tx.school.findFirst({ where: { id: p.schoolId }, select: { paystackSubaccountCode: true } });
      return { student, existing, subaccount: school?.paystackSubaccountCode ?? null };
    });
    if (pre.existing) return this.toDto(pre.existing as VaRow);

    const [firstName, ...rest] = pre.student.name.split(" ");
    const { customerCode } = await this.paystack.createCustomer({
      email: pre.student.email,
      firstName: firstName || "Student",
      lastName: rest.join(" ") || "Account",
    });
    // Split to the SCHOOL's subaccount when it has one: a transfer into an
    // account made without one lands in the PLATFORM's account (and is then
    // owed to the school). What it was made with is recorded beside it.
    const { accountNumber, bankName } = await this.paystack.createDedicatedAccount(customerCode, pre.subaccount);

    const created = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await tx.studentVirtualAccount.create({
        data: { schoolId: p.schoolId, studentId, customerCode, accountNumber, bankName, splitTo: pre.subaccount ?? "PLATFORM" },
      });
      await this.audit.record(
        {
          actorId: p.userId,
          action: "fee.virtual_account.provision",
          entity: "student_virtual_account",
          entityId: row.id,
          schoolId: p.schoolId,
          metadata: { studentId, accountLast4: accountNumber.slice(-4), bankName },
        },
        tx,
      );
      const guardians = await tx.parentChild.findMany({ where: { studentId }, select: { parentId: true } });
      return { row, recipients: [...new Set([...guardians.map((g: { parentId: string }) => g.parentId), studentId])] };
    });

    for (const recipientId of created.recipients) {
      try {
        await this.notifications.enqueue(this.ctx(p), {
          recipientId,
          type: "BILLING",
          title: "Dedicated fee account assigned",
          body: `School fees for ${pre.student.name} can now be paid by bank transfer to ${accountNumber} (${bankName}). Transfers credit the oldest unpaid invoice automatically.`,
          data: { studentId },
          channels: ["EMAIL"],
        });
      } catch {
        // best-effort per recipient
      }
    }
    return this.toDto(created.row as VaRow);
  }

  /** Self / guardian / staff read — 404-not-403 for everyone else. */
  async getForStudent(p: Principal, studentId: string): Promise<VirtualAccountDto> {
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      if (!(await this.canSee(tx, p, studentId))) throw new NotFoundException("Not found");
      const row = await tx.studentVirtualAccount.findFirst({ where: { studentId } });
      if (!row) throw new NotFoundException("Not found");
      return this.toDto(row as VaRow);
    });
  }

  private async canSee(tx: TenantTx, p: Principal, studentId: string): Promise<boolean> {
    if (p.userId === studentId) return true;
    const link = await tx.parentChild.findFirst({ where: { parentId: p.userId, studentId }, select: { id: true } });
    if (link) return true;
    // The finance read scope, plus a TEACHER (who may tell a family the
    // account number). No super_admin: no standing scope over a school's data.
    return inFinanceReadScope(p.roles) || p.roles.includes("teacher");
  }

  /** Which pupil a dedicated account belongs to — a cross-tenant read (the
   *  transfer carries only the customer code), so the privileged step, and the
   *  only one: placing the money then runs in the pupil's own school. */
  @RunsPrivileged()
  async dedicatedAccountOf(code: string, reference: string): Promise<{ schoolId: string; studentId: string; active: boolean; splitTo: string | null } | null> {
    const client = this.privileged.client;
    if (!client) {
      throw new Error(`dedicated transfer ${reference}: the privileged database is unavailable, so the account cannot be mapped to a pupil — retry`);
    }
    return client.studentVirtualAccount.findFirst({
      where: { customerCode: code },
      select: { schoolId: true, studentId: true, active: true, splitTo: true },
    });
  }

  /**
   * Webhook path: a charge.success with channel dedicated_nuban / no metadata.
   * Map customer code -> student (privileged), credit the OLDEST open invoice.
   */
  async applyDedicatedCredit(event: PaystackEvent): Promise<{ ok: boolean }> {
    const code = event.data.customer?.customer_code;
    if (!code) return { ok: true };
    // A TRANSFER WE CANNOT PLACE IS A FAILURE, NOT A SUCCESS. Both branches
    // below used to log a warning and answer `{ ok: true }`: the webhook inbox
    // recorded the delivery PROCESSED, the provider stopped retrying, and a
    // family's money sat in the platform's account with no row anywhere — the
    // one outcome the inbox exists to make visible. Throwing marks the event
    // FAILED with this reason in /operator/gateway-events (replayable once the
    // cause is fixed) and lets the provider retry; settlement is idempotent on
    // the reference, so a retry can never post twice.
    const va = await this.dedicatedAccountOf(code, event.data.reference ?? "?");
    if (!va) {
      this.logger.error(`dedicated transfer ${event.data.reference}: no pupil holds customer ${code} — left FAILED for the operator`);
      throw new Error(
        `dedicated transfer ${event.data.reference}: customer ${code} is not any pupil's dedicated account — money received but not placed; find the payer, then replay`,
      );
    }
    const target = await this.db.runAsTenant({ schoolId: va.schoolId, userId: SYSTEM_ACTOR_ID }, async (tx) => {
      const inv = await tx.invoice.findFirst({
        where: { studentId: va.studentId, status: { in: ["ISSUED", "PARTIALLY_PAID"] } },
        orderBy: [{ dueDate: "asc" }, { createdAt: "asc" }],
        select: { id: true, createdById: true },
      });
      if (inv) return { invoiceId: inv.id, finance: [] as string[] };
      const finance = await tx.userRole.findMany({
        where: { role: { name: { in: [...FINANCE_OFFICE_ROLES] } } },
        select: { userId: true },
        distinct: ["userId"],
      });
      return { invoiceId: null, finance: finance.map((f: { userId: string }) => f.userId) };
    });

    if (target.invoiceId) {
      await this.settlement.applyOnlinePayment({
        schoolId: va.schoolId,
        invoiceId: target.invoiceId,
        creditMinor: event.data.amount,
        chargedMinor: event.data.amount,
        currency: (event.data.currency ?? "").toUpperCase(),
        reference: event.data.reference,
        note: "Bank transfer (dedicated account)",
        method: "BANK_TRANSFER",
        // Where this transfer landed, as the account was made to split it.
        splitTo: va.splitTo,
      });
      return { ok: true };
    }
    // No open invoice: the money goes to the student's CREDIT balance
    // (idempotent on the transfer reference) and finance is told — it will be
    // applied to the next invoice, never guessed onto a closed one.
    const credited = await this.paymentPlans.addCreditFromTransfer(
      va.schoolId,
      va.studentId,
      event.data.amount,
      event.data.reference,
      // The CHARGE's currency, exactly as the invoice branch above passes it.
      // A dedicated NUBAN settles in naira whatever the school's own currency
      // is, so inheriting the school's would have mislabelled every one.
      (event.data.currency ?? "").toUpperCase(),
      // Where it landed: an account made with no split puts it in the
      // platform's account, and the school is owed it.
      va.splitTo,
    );
    if (!credited) return { ok: true }; // gateway retry
    // The EVENT's currency, not a hard-coded NGN: a bank transfer in another
    // currency was being both mislabelled and misscaled in the alert finance
    // reads to reconcile it.
    const amount = formatMoney(event.data.amount, event.data.currency ?? "NGN");
    for (const recipientId of target.finance) {
      try {
        await this.notifications.enqueue(
          { schoolId: va.schoolId, userId: recipientId },
          {
            recipientId,
            type: "BILLING",
            title: "Bank transfer added to credit balance",
            body: `${amount} arrived on a student's dedicated account (ref ${event.data.reference}) with no open invoice — it was added to their credit balance. Apply it from the next invoice's page.`,
            data: { studentId: va.studentId, reference: event.data.reference, amountMinor: event.data.amount },
            channels: ["EMAIL"],
          },
        );
      } catch {
        // best-effort per recipient
      }
    }
    return { ok: true };
  }
}

// Narrow re-export so PaymentGatewayService can gate dispatch without
// re-deriving the rule: a dedicated-account credit is a charge.success with no
// metadata kind and a customer code.
export function isDedicatedAccountCredit(event: PaystackEvent): boolean {
  const kind = (event.data.metadata as { kind?: string } | undefined)?.kind;
  return !kind && (event.data.channel === "dedicated_nuban" || !!event.data.customer?.customer_code);
}
