import { AllocationController } from "./allocation.controller";
import { AllocationService } from "./allocation.service";
import { PublicReceiptController } from "./public-receipt.controller";
import { PublicStatementController } from "./public-statement.controller";
import { StatementVerifyService } from "./statement-verify.service";
import { ReceiptVerifyService } from "./receipt-verify.service";
import { ReceiptService } from "./receipt.service";
import { CashierController } from "./cashier.controller";
import { CashierService } from "./cashier.service";
import { PaymentEvidenceService } from "./payment-evidence.service";
import { StatementService } from "./statement.service";
import { REFUND_RECOVERY_QUEUE, RefundService } from "./refund.service";
import { RefundRecoveryProcessor } from "./refund-recovery.processor";
import { RefundRecoveryScheduler } from "./refund-recovery.scheduler";
import { SETTLEMENT_APPLY_QUEUE, SettlementApplyScheduler } from "./settlement-apply.scheduler";
import { SettlementApplyProcessor } from "./settlement-apply.processor";
import { SETTLEMENT_FILE_MAX_BYTES, SettlementImportService } from "./settlement-import.service";
import { SettlementController } from "./settlement.controller";
import { SettlementHoldController } from "./settlement-hold.controller";
import { ReconciliationCaseController } from "./reconciliation-case.controller";
import { FamilyFeesController } from "./family-fees.controller";
import { FeeQueryController } from "./fee-query.controller";
import { FeeQueryService } from "./fee-query.service";
import { FinanceReportsController } from "./finance-reports.controller";
import { FinanceReportsService } from "./finance-reports.service";
import { ReconciliationCaseService } from "./reconciliation-case.service";
import { SETTLEMENT_SYNC_QUEUE, SettlementSyncService } from "./settlement-sync.service";
import { SettlementSyncProcessor } from "./settlement-sync.processor";
import { SettlementSyncScheduler } from "./settlement-sync.scheduler";
import { textBodyMiddleware } from "../common/text-body.middleware";
import { RefundController } from "./refund.controller";
import { STORAGE_PROVIDER, StubStorageProvider } from "../documents/storage.provider";
import { S3StorageProvider } from "../documents/s3-storage.provider";
import { usingS3 } from "../documents/storage-provider.config";
import { WorkflowModule } from "../workflow/workflow.module";
import { MoneyControlService } from "./money-control.service";
import { MiddlewareConsumer, Module, NestModule, RequestMethod } from "@nestjs/common";
import { BullModule } from "@nestjs/bullmq";
import { FeesController } from "./fees.controller";
import { FeeScheduleController } from "./fee-schedule.controller";
import { FeeScheduleService } from "./fee-schedule.service";
import { FeeDiscountController } from "./fee-discount.controller";
import { FeeDiscountService } from "./fee-discount.service";
import { GatewayInboxController } from "./gateway-inbox.controller";
import { GatewayInboxService } from "./gateway-inbox.service";
import { FeesService } from "./fees.service";
import { PaymentGatewayService } from "./payment-gateway.service";
import { DisputesModule } from "./disputes.module";
import { SettlementModule } from "./settlement.module";
import { MobileMoneyModule } from "../payments/mobile-money.module";
import { FEE_RECONCILE_QUEUE, PaymentReconciliationService } from "./reconciliation.service";
import { PaymentReconciliationScheduler } from "./reconciliation.scheduler";
import { PaymentReconciliationProcessor } from "./reconciliation.processor";
import { VirtualAccountsService } from "./virtual-accounts.service";
import { PaymentPlansService } from "./payment-plans.service";
import { FEE_OPS_QUEUE, FeeOpsService } from "./fee-ops.service";
import { FeeOpsScheduler } from "./fee-ops.scheduler";
import { FeeOpsProcessor } from "./fee-ops.processor";
import { NotificationModule } from "../notifications/notification.module";
import { PaymentsModule } from "../payments/payments.module";
import { BillingModule } from "../billing/billing.module";
// A leaf module (controller + service + storage provider), so importing it
// here cannot create a cycle — verified by module-graph.spec.ts.
import { BrandingModule } from "../branding/branding.module";
import { AdmissionsModule } from "../admissions/admissions.module";

// Depends on the global FoundationModule (TENANT_DATABASE, AUDIT_LOG_SERVICE,
// auth guard). Imports NotificationModule to alert guardians on invoice issue
// and full payment, the shared PaymentsModule (Paystack client), and BillingModule
// so the single account-wide webhook can dispatch subscription events to it
// (one-way dep fees -> billing; billing never imports fees).
@Module({
  // AdmissionsModule: the single account-wide webhook also dispatches
  // metadata.kind === "admission_form" charges to it (one-way fees -> admissions).
  imports: [
    NotificationModule,
    PaymentsModule,
    BillingModule,
    BrandingModule,
    AdmissionsModule,
    DisputesModule,
    SettlementModule,
    MobileMoneyModule,
    // Money-control changes (settlement account, approval threshold) are
    // MONEY_CONTROL_CHANGE workflow requests applied by a finalized hook.
    WorkflowModule,
    BullModule.registerQueue({ name: FEE_RECONCILE_QUEUE }),
    BullModule.registerQueue({ name: FEE_OPS_QUEUE }),
    BullModule.registerQueue({ name: REFUND_RECOVERY_QUEUE }),
    BullModule.registerQueue({ name: SETTLEMENT_APPLY_QUEUE }),
    BullModule.registerQueue({ name: SETTLEMENT_SYNC_QUEUE }),
  ],
  controllers: [FeesController, FeeScheduleController, FeeDiscountController, GatewayInboxController, AllocationController, PublicReceiptController, PublicStatementController, CashierController, RefundController, SettlementController, SettlementHoldController, ReconciliationCaseController, FamilyFeesController, FeeQueryController, FinanceReportsController],
  providers: [
    FeesService,
    PaymentGatewayService,
    VirtualAccountsService,
    PaymentPlansService,
    FeeOpsService,
    MoneyControlService,
    // Fee schedules (stage 2): FEE_SCHEDULE_APPROVAL requests finalised by a hook.
    FeeScheduleService,
    // Standing discounts (stage 3): STUDENT_DISCOUNT_APPROVAL, same pattern.
    FeeDiscountService,
    // The webhook inbox's operator view + replay (stage 4).
    GatewayInboxService,
    // Moving applied money + cancel-into-credit (stage 5b): PAYMENT_REALLOCATION
    // and INVOICE_CANCEL_TO_CREDIT requests finalised by its hooks.
    AllocationService,
    // The public receipt check (stage 6a) — slug first, then the school's GUC.
    ReceiptVerifyService,
    StatementVerifyService,
    // Voiding a receipt (stage 6b): RECEIPT_VOID requests finalised by its hook.
    ReceiptService,
    // The cash desk's end of day and pupil finder (stage 6c).
    CashierService,
    // Proof of payment on a payment keyed at the desk (stage 6c).
    PaymentEvidenceService,
    // A pupil's account statement (stage 6d).
    StatementService,
    // Refund requests (stage 7a): REFUND_REQUEST requests finalised by its hook,
    // and the hourly sweep that asks the card provider about refunds in flight.
    RefundService,
    RefundRecoveryProcessor,
    RefundRecoveryScheduler,
    SettlementApplyProcessor,
    SettlementApplyScheduler,
    // Settlements: import and matching (stage 7c).
    SettlementImportService,
    // The daily Paystack settlement pull (stage 7c part 2) — off unless switched on.
    SettlementSyncService,
    SettlementSyncProcessor,
    SettlementSyncScheduler,
    // Reconciliation cases (stage 7d): RECON_WRITE_OFF requests finalised by its hook.
    ReconciliationCaseService,
    // A family's questions about bills and payments (stage 8c).
    FeeQueryService,
    // The finance reports (stage 8d).
    FinanceReportsService,
    // Its presigned upload/download — bound HERE, as every module that stores
    // files does (documents, workflow, discipline, hr): STORAGE_PROVIDER=s3
    // binds the real presigner, else the local stub. Importing a module to get
    // it would risk the cycle module-graph.spec exists to prevent.
    { provide: STORAGE_PROVIDER, useClass: usingS3() ? S3StorageProvider : StubStorageProvider },
    FeeOpsScheduler,
    FeeOpsProcessor,
    PaymentReconciliationService,
    PaymentReconciliationScheduler,
    PaymentReconciliationProcessor,
  ],
  exports: [FeesService],
})
export class FeesModule implements NestModule {
  // A settlement file is the request body (stage 7c) and can be over a megabyte.
  // A text parser on THAT route alone, with its own ceiling: the JSON limit every
  // other route has is left exactly as it was.
  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(textBodyMiddleware(SETTLEMENT_FILE_MAX_BYTES))
      .forRoutes({ path: "fees/settlements/import", method: RequestMethod.POST });
  }
}
