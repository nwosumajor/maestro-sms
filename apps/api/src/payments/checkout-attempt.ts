// =============================================================================
// A hosted checkout is recorded BEFORE the provider is asked — for every purpose
// =============================================================================
// Stage 4 gave an invoice payment a `payment_attempt`: written before the
// provider is asked, a still-open checkout handed back instead of a second one
// opened, a racing click refused, a provider failure recorded with its reason,
// and one reference from the checkout to the settlement. Every OTHER checkout —
// a subscription renewal, add-on or true-up, a parent's prepayment, a school's
// message-credit bundle, an applicant's admission-form fee — asked the provider
// with nothing written first: a double click opened two live links (each
// payable), a timeout left no trace, the reference existed nowhere but the
// provider. The same rule now applies to all of them, written ONCE here.
//
// Transaction-level, on purpose: each caller computes its amount and writes its
// own intent (a pending subscription payment, say) inside its own transaction,
// and `beginCheckoutInTx` runs IN that transaction — so a handed-back checkout
// writes no second intent, and the advisory lock is held until it commits.
// Plain functions rather than an injected provider: four modules use them, and
// a shared provider is how this codebase has made a module cycle before.
// =============================================================================

import { ConflictException } from "@nestjs/common";
import type { AuditLogService, TenantContext, TenantDatabase, TenantTx } from "../integrity/integrity.foundation";

/** How long an opened checkout is handed back instead of opening another. */
export const CHECKOUT_REUSE_MS = 30 * 60_000;
/** A CREATED attempt older than this belongs to a process that died. */
export const CHECKOUT_STALE_OPENING_MS = 2 * 60_000;

export type CheckoutPurpose = "SUBSCRIPTION" | "PREPAY" | "MESSAGE_CREDITS" | "ADMISSION_FORM";

export interface CheckoutRequest {
  purpose: CheckoutPurpose;
  /** What is being paid for, within the purpose: "ADDON:hostels", a pupil id,
   *  a bundle id, an application id. Two checkouts for the same subject, payer
   *  and amount are the same checkout. */
  subjectKey: string;
  schoolId: string;
  /** Null only when the payer has no account (an admission applicant). */
  payerId: string | null;
  /** Who the audit row names: the payer, or the SYSTEM actor for a public payer. */
  actorId: string;
  provider: "PAYSTACK" | "STRIPE";
  currency: string;
  amountMinor: number;
  /** The reference a NEW checkout will use (a handed-back one keeps its own). */
  reference: string;
  /** Where the money goes: a school's subaccount code, or "PLATFORM". Required:
   *  "was this the school's money, held by the platform?" is answered from it. */
  splitTo: string;
}

export type CheckoutDecision =
  | { kind: "reuse"; attemptId: string; reference: string; authorizationUrl: string }
  | { kind: "new"; attemptId: string; reference: string };

const lockKey = (r: CheckoutRequest) => `checkout:${r.schoolId}:${r.purpose}:${r.subjectKey}:${r.payerId ?? "anonymous"}`;

/**
 * Inside the caller's transaction: hand back a live checkout for the same thing,
 * refuse one still being opened, or record a new one (CREATED) to be completed
 * once the provider answers. On "reuse" the caller writes nothing more and
 * returns the handed-back link.
 */
export async function beginCheckoutInTx(tx: TenantTx, audit: AuditLogService, r: CheckoutRequest): Promise<CheckoutDecision> {
  // One opener at a time per (thing paid for, payer): a second click queues
  // here and finds the first one's checkout instead of racing it.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey(r)}))`;
  const now = new Date();
  const same = { schoolId: r.schoolId, purpose: r.purpose, subjectKey: r.subjectKey, payerId: r.payerId };
  // The EARLIER state first (see PaymentGatewayService.withAttempt): a CREATED
  // row seen here is refused; one that has just become PENDING is handed back.
  const starting = await tx.paymentAttempt.findFirst({ where: { ...same, status: "CREATED" }, select: { id: true, createdAt: true } });
  if (starting && starting.createdAt.getTime() > now.getTime() - CHECKOUT_STALE_OPENING_MS) {
    throw new ConflictException("This payment is already being started — wait a moment, then try again.");
  }
  if (starting) {
    // Left by a process that died between asking the provider and recording the
    // answer: nobody got a link from it. (It still settles if money arrives.)
    await tx.paymentAttempt.updateMany({
      where: { id: starting.id, status: "CREATED" },
      data: { status: "FAILED", failureReason: "Never completed — the server stopped while opening the checkout" },
    });
  }
  const open = await tx.paymentAttempt.findFirst({
    where: {
      ...same,
      provider: r.provider,
      currency: r.currency,
      chargedMinor: r.amountMinor,
      // A checkout opened to another destination (before an account change) is not this one.
      splitTo: r.splitTo,
      status: "PENDING",
      expiresAt: { gt: now },
      authorizationUrl: { not: null },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, reference: true, authorizationUrl: true },
  });
  if (open?.authorizationUrl) return { kind: "reuse", attemptId: open.id, reference: open.reference, authorizationUrl: open.authorizationUrl };
  const created = await tx.paymentAttempt
    .create({
      data: {
        schoolId: r.schoolId,
        purpose: r.purpose,
        subjectKey: r.subjectKey,
        reference: r.reference,
        payerId: r.payerId,
        provider: r.provider,
        currency: r.currency,
        invoiceAmountMinor: r.amountMinor,
        chargedMinor: r.amountMinor,
        splitTo: r.splitTo,
      },
      select: { id: true },
    })
    .catch((e: unknown) => {
      // The one-opening index caught a racing click — the same answer as above.
      if ((e as { code?: string }).code === "P2002") throw new ConflictException("This payment is already being started — wait a moment, then try again.");
      throw e;
    });
  await audit.record(
    {
      actorId: r.actorId,
      action: "payment.checkout.attempt",
      entity: "payment_attempt",
      entityId: created.id,
      schoolId: r.schoolId,
      metadata: { purpose: r.purpose, subjectKey: r.subjectKey, reference: r.reference, provider: r.provider, chargedMinor: r.amountMinor, currency: r.currency },
    },
    tx,
  );
  return { kind: "new", attemptId: created.id, reference: r.reference };
}

/** The provider gave a link: the checkout is live, and handed back for a while. */
export async function completeCheckout(db: TenantDatabase, ctx: TenantContext, attemptId: string, authorizationUrl: string): Promise<void> {
  await db.runAsTenant(ctx, (tx) =>
    tx.paymentAttempt.updateMany({
      where: { id: attemptId, status: "CREATED" },
      data: { status: "PENDING", authorizationUrl, expiresAt: new Date(Date.now() + CHECKOUT_REUSE_MS) },
    }),
  );
}

/** The provider refused or could not be reached: recorded, with the reason. */
export async function failCheckout(db: TenantDatabase, ctx: TenantContext, attemptId: string, err: unknown): Promise<void> {
  await db.runAsTenant(ctx, (tx) =>
    tx.paymentAttempt.updateMany({
      where: { id: attemptId, status: "CREATED" },
      // The message, and the technical cause behind a friendly one ("fetch failed").
      data: { status: "FAILED", failureReason: failureText(err).slice(0, 500) },
    }),
  );
}

function failureText(err: unknown): string {
  const e = err as Error & { cause?: unknown };
  const cause = e?.cause instanceof Error ? ` (${e.cause.message})` : "";
  return `${String(e?.message ?? err)}${cause}`;
}

/**
 * In the settlement's own transaction: the checkout this money came through is
 * SUCCEEDED. By reference, so the webhook, the return-to-site verify and any
 * sweep agree; a no-op for a reference with no checkout (an older one, or a
 * saved-card renewal that never opened a page).
 */
export async function markCheckoutSucceeded(tx: TenantTx, reference: string): Promise<void> {
  await tx.paymentAttempt.updateMany({
    where: { reference, status: { in: ["CREATED", "PENDING", "FAILED"] } },
    data: { status: "SUCCEEDED", settledAt: new Date() },
  });
}
