// =============================================================================
// StripeWebhookService — route ONE verified Stripe event (finance stage 4)
// =============================================================================
// Moved out of BillingController so the webhook and an operator's REPLAY of a
// stored event share ONE dispatcher: a replay must not be able to take a path
// the original delivery would not have. Chargebacks go to the shared dispute
// ingestion; kind=invoice checkouts (USD fees) to the shared settlement path;
// everything else is subscription settlement.
// =============================================================================

import { Injectable } from "@nestjs/common";
import type { StripeEvent } from "../payments/stripe.service";
import { DisputesService } from "../fees/disputes.service";
import { InvoiceSettlementService } from "../fees/settlement.service";
import { BillingService } from "./billing.service";

@Injectable()
export class StripeWebhookService {
  constructor(
    private readonly billing: BillingService,
    private readonly disputes: DisputesService,
    private readonly settlement: InvoiceSettlementService,
  ) {}

  async dispatch(event: StripeEvent): Promise<{ ok: boolean }> {
    if (event.type.startsWith("charge.dispute.")) return this.disputes.applyStripeDisputeEvent(event);
    const meta = (event.data.object.metadata ?? {}) as { kind?: string };
    if (meta.kind === "invoice") return this.applyStripeInvoicePayment(event);
    return this.billing.applyStripeSubscriptionEvent(event);
  }

  /** checkout.session.completed for a USD invoice: post through the shared,
   *  idempotent settlement path (same guarantees as the Paystack rail). */
  private async applyStripeInvoicePayment(event: StripeEvent): Promise<{ ok: boolean }> {
    if (event.type !== "checkout.session.completed") return { ok: true };
    const obj = event.data.object;
    if (obj.payment_status && obj.payment_status !== "paid") return { ok: true };
    const meta = (obj.metadata ?? {}) as {
      invoiceId?: string;
      schoolId?: string;
      payerId?: string;
      invoiceAmountMinor?: string;
    };
    const reference = obj.client_reference_id;
    if (!meta.invoiceId || !meta.schoolId || !reference) return { ok: true };
    const charged = obj.amount_total ?? Number(meta.invoiceAmountMinor ?? 0);
    const credit = Number(meta.invoiceAmountMinor ?? 0) > 0 ? Number(meta.invoiceAmountMinor) : charged;
    await this.settlement.applyOnlinePayment({
      schoolId: meta.schoolId,
      invoiceId: meta.invoiceId,
      creditMinor: credit,
      chargedMinor: charged,
      currency: (obj.currency ?? "").toUpperCase(),
      reference,
      payerId: meta.payerId,
      note: "Online (Stripe, USD)",
    });
    return { ok: true };
  }
}
