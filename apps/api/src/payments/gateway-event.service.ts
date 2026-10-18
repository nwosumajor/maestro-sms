// =============================================================================
// GatewayEventService — append-only log of every VERIFIED webhook event
// =============================================================================
// One call per verified event, from both webhook routes, BEFORE dispatch —
// so the raw evidence exists even when downstream processing drops the event
// (unmappable tenant, unknown kind, a bug). Best-effort by contract: a log
// failure must never fail the webhook (the gateway would retry forever).
// Raw parameterized INSERT (no Prisma create): the app role has no UPDATE/
// DELETE on the table and writes happen with NO tenant GUC — see rls/79.
//
// THE INBOX (finance stage 4). The card webhooks go through `process`, which
// records the delivery AND claims it, runs the dispatch, and records how it
// ended — PROCESSED or FAILED with the reason — so a delivery that failed
// downstream is something an operator can SEE and replay instead of a log line.
// A redelivery of an event already PROCESSED is answered 2xx and not dispatched
// again. Status changes go through two SECURITY DEFINER functions (rls/118):
// the app role can record what became of a delivery and can never edit what
// was delivered. `record` (no claim, status NULL) remains for the mobile-money
// callbacks, which have no stable event identity.
// =============================================================================

import { Injectable, Logger } from "@nestjs/common";
import { prisma } from "@sms/db";
import { payloadHash } from "./webhook-event-id";

export type GatewayName = "PAYSTACK" | "STRIPE" | "MPESA" | "MTN_MOMO" | "AIRTEL";

export interface InboundEvent {
  gateway: GatewayName;
  eventType: string;
  reference?: string | null;
  schoolId?: string | null;
  payload: unknown;
  /** From `webhook-event-id.ts`; null = no stable identity (never de-duplicated). */
  providerEventId: string | null;
}

@Injectable()
export class GatewayEventService {
  private readonly logger = new Logger("GatewayEvents");

  async record(input: {
    /** The rail. Mobile-money entries are logged here too, so one table answers
     *  "what did a gateway tell us and when" whatever the rail. */
    gateway: GatewayName;
    eventType: string;
    reference?: string | null;
    schoolId?: string | null;
    payload: unknown;
  }): Promise<void> {
    try {
      await prisma.$executeRaw`
        INSERT INTO "gateway_event" (id, "schoolId", gateway, "eventType", reference, payload)
        VALUES (gen_random_uuid(), ${input.schoolId ?? null}::uuid, ${input.gateway}, ${input.eventType},
                ${input.reference ?? null}, ${JSON.stringify(input.payload)}::jsonb)`;
    } catch (e) {
      this.logger.warn(`gateway event log failed (${input.gateway} ${input.eventType}): ${(e as Error).message}`);
    }
  }

  /**
   * Record a verified delivery, claim it, dispatch it, and record the outcome.
   *
   * - Already PROCESSED (or being processed right now): not dispatched again;
   *   answered `{ ok: true, duplicate: true }`.
   * - Dispatch throws: the event is marked FAILED with the reason and the
   *   error is RE-THROWN, so the provider still sees a non-2xx and retries —
   *   exactly as before the inbox. The retry is claimed again (FAILED is
   *   claimable) and so is an operator's replay.
   * - The inbox itself unavailable (the database refused the insert): the
   *   dispatch still runs. Losing the bookkeeping must never lose a payment;
   *   downstream settlement is idempotent on the reference regardless.
   */
  async process<T>(input: InboundEvent, dispatch: () => Promise<T>): Promise<T | { ok: true; duplicate: true }> {
    const claim = await this.receive(input);
    if (claim && !claim.claimed) return { ok: true, duplicate: true };
    try {
      const out = await dispatch();
      if (claim) await this.finish(claim.eventId, true, null);
      return out;
    } catch (err) {
      if (claim) await this.finish(claim.eventId, false, String((err as Error)?.message ?? err));
      throw err;
    }
  }

  /** Record + claim. Null when the inbox could not be written (see `process`). */
  async receive(input: InboundEvent): Promise<{ eventId: string; claimed: boolean; priorStatus: string | null } | null> {
    try {
      const rows = await prisma.$queryRaw<Array<{ event_id: string; prior_status: string | null; claimed: boolean }>>`
        SELECT event_id, prior_status, claimed FROM gateway_event_receive(
          ${input.gateway}, ${input.eventType}, ${input.reference ?? null}, ${input.schoolId ?? null}::uuid,
          ${JSON.stringify(input.payload)}::jsonb, ${input.providerEventId}, ${payloadHash(input.payload)})`;
      const r = rows[0];
      return r ? { eventId: r.event_id, claimed: r.claimed, priorStatus: r.prior_status } : null;
    } catch (e) {
      this.logger.error(`gateway inbox unavailable (${input.gateway} ${input.eventType}) — dispatching anyway: ${(e as Error).message}`);
      return null;
    }
  }

  /** Claim a FAILED (or stuck) event for an operator replay. */
  async claim(eventId: string): Promise<boolean> {
    const rows = await prisma.$queryRaw<Array<{ claimed: boolean }>>`SELECT gateway_event_claim(${eventId}::uuid) AS claimed`;
    return rows[0]?.claimed === true;
  }

  async finish(eventId: string, ok: boolean, reason: string | null): Promise<void> {
    try {
      await prisma.$executeRaw`SELECT gateway_event_finish(${eventId}::uuid, ${ok}, ${reason})`;
    } catch (e) {
      // The event stays PROCESSING and becomes claimable again after ten
      // minutes — a retry or a replay picks it up. Logged, never thrown: the
      // dispatch outcome is what the caller must act on.
      this.logger.error(`gateway inbox could not record the outcome of ${eventId}: ${(e as Error).message}`);
    }
  }
}
