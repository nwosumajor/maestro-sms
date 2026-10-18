import { Module } from "@nestjs/common";
import { BullModule } from "@nestjs/bullmq";
import { NotificationModule } from "../notifications/notification.module";
import { PaymentsModule } from "../payments/payments.module";
import { BILLING_DATABASE, BILLING_DUNNING_QUEUE } from "./billing.constants";
import { BillingController } from "./billing.controller";
import { BillingService } from "./billing.service";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import { BillingDunningService } from "./billing-dunning.service";
import { BillingDunningScheduler } from "./billing-dunning.scheduler";
import { BillingDunningProcessor } from "./billing-dunning.processor";
import { PlanPricingService } from "./plan-pricing.service";
import { AddonPricingService } from "./addon-pricing.service";
import { ReferralService } from "./referral.service";
import { PlatformFeeService } from "./platform-fee.service";
import { GrowthService } from "./growth.service";
import { StripeWebhookService } from "./stripe-webhook.service";
import { DisputesModule } from "../fees/disputes.module";
import { SettlementModule } from "../fees/settlement.module";

// School self-serve platform billing. Depends on the global FoundationModule
// (TENANT_DATABASE, AUDIT_LOG_SERVICE, ModuleEntitlementService), the shared
// PaystackService, and NotificationModule (payment confirmation + dunning
// reminders). Exports BillingService so the Fees webhook can dispatch verified
// `metadata.kind === "subscription"` events to it (one-way dep fees -> billing).
@Module({
  imports: [
    NotificationModule,
    PaymentsModule,
    // Stripe dispute events (charge.dispute.*) arriving on the billing webhook
    // route to the shared dispute ingestion (one-way billing -> disputes), and
    // kind=invoice checkouts (USD fees) to the shared settlement path.
    DisputesModule,
    SettlementModule,
    BullModule.registerQueue({ name: BILLING_DUNNING_QUEUE }),
  ],
  controllers: [BillingController],
  providers: [
    BillingService,
    BillingDunningService,
    BillingDunningScheduler,
    BillingDunningProcessor,
    PlanPricingService,
    AddonPricingService,
    ReferralService,
    PlatformFeeService,
    GrowthService,
    // The ONE Stripe dispatcher — the webhook and an operator's replay (stage 4).
    StripeWebhookService,
    { provide: BILLING_DATABASE, useExisting: PrivilegedDatabaseService },
  ],
  // PlanPricingService is exported for the operator console (super_admin sets
  // tier prices, step-up gated) and the public pricing endpoint (landing page).
  // PlatformFeeService feeds the fees payment gateway (take-rate) + operator PUT.
  // GrowthService feeds operator promo/agent management + provisioning attribution.
  exports: [BillingService, PlanPricingService, AddonPricingService, PlatformFeeService, GrowthService, StripeWebhookService],
})
export class BillingModule {}
