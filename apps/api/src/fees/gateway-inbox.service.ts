// =============================================================================
// GatewayInboxService — the operator's view of webhook deliveries (stage 4)
// =============================================================================
// Plan §6.6. Every verified card-gateway delivery is recorded, claimed and
// given an outcome by GatewayEventService.process. This is where a FAILED one
// (or one stuck mid-processing because its process died) is SEEN and REPLAYED
// — re-dispatched from the stored, already-verified payload through the SAME
// dispatcher the webhook uses, so a replay cannot take a path the original
// delivery would not have. Settlement is idempotent on the reference, so a
// replay of a payment that did post in the end posts nothing twice.
//
// CROSS-TENANT by nature (the inbox is the platform's, and an unresolved event
// belongs to no school), so it is gated on `fee.reconcile.run` — super_admin
// only — and reads through the privileged client. The payload never leaves the
// server. Every replay is audited to the operator.
// =============================================================================

import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { Prisma } from "@sms/db";
import type { GatewayEventPageDto, GatewayEventRowDto, GatewayEventStatusValue } from "@sms/types";
import { AUDIT_LOG_SERVICE, type AuditLogService, type Principal, type TenantTx } from "../integrity/integrity.foundation";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import { GatewayEventService } from "../payments/gateway-event.service";
import type { PaystackEvent } from "../payments/paystack.service";
import type { StripeEvent } from "../payments/stripe.service";
import { StripeWebhookService } from "../billing/stripe-webhook.service";
import { PaymentGatewayService } from "./payment-gateway.service";

import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
const PAGE_SIZE = 50;
const STUCK_MS = 10 * 60_000;
/** The PROCESSED tab looks back this far. Processed deliveries are the whole
 *  two-year retention window — millions of rows at platform scale — and the
 *  tab is for "did this one arrive?", not a census; the other tabs are the work
 *  and are small by nature. */
export const PROCESSED_WINDOW_DAYS = 30;

@Injectable()
export class GatewayInboxService {
  constructor(
    private readonly privileged: PrivilegedDatabaseService,
    private readonly events: GatewayEventService,
    private readonly paystack: PaymentGatewayService,
    private readonly stripe: StripeWebhookService,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
  ) {}

  private db() {
    const c = this.privileged.client;
    if (!c) throw new ServiceUnavailableException("The webhook inbox needs the privileged database connection");
    return c;
  }

  /**
   * The inbox, OLDEST first within the filter — a failed delivery is worked
   * oldest first, like any queue of money in limbo. `status` defaults to the
   * work: FAILED and stuck.
   */
  @RunsPrivileged()
  async list(opts: { status?: GatewayEventStatusValue | "ATTENTION"; gateway?: string; page?: number }): Promise<GatewayEventPageDto> {
    const db = this.db();
    const page = Math.max(1, opts.page ?? 1);
    const stuckBefore = new Date(Date.now() - STUCK_MS);
    const attention: Prisma.GatewayEventWhereInput = {
      OR: [{ status: "FAILED" }, { status: { in: ["PROCESSING", "RECEIVED"] }, lastAttemptAt: { lt: stuckBefore } }],
    };
    const where: Prisma.GatewayEventWhereInput = {
      ...(opts.gateway ? { gateway: opts.gateway } : {}),
      ...(!opts.status || opts.status === "ATTENTION" ? attention : { status: opts.status }),
      ...(opts.status === "PROCESSED" ? { receivedAt: { gte: new Date(Date.now() - PROCESSED_WINDOW_DAYS * 86_400_000) } } : {}),
    };
    const [total, rows, failed, stuck] = await Promise.all([
      db.gatewayEvent.count({ where }),
      db.gatewayEvent.findMany({
        where,
        orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
        skip: (page - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
        select: {
          id: true, gateway: true, eventType: true, reference: true, schoolId: true, status: true, attemptCount: true,
          receivedAt: true, lastAttemptAt: true, processedAt: true, failureReason: true,
        },
      }),
      db.gatewayEvent.count({ where: { status: "FAILED" } }),
      db.gatewayEvent.count({ where: { status: { in: ["PROCESSING", "RECEIVED"] }, lastAttemptAt: { lt: stuckBefore } } }),
    ]);
    const schoolIds = [...new Set(rows.map((r) => r.schoolId).filter((x): x is string => !!x))];
    const schools = schoolIds.length ? await db.school.findMany({ where: { id: { in: schoolIds } }, select: { id: true, name: true } }) : [];
    const name = new Map(schools.map((s) => [s.id, s.name]));
    const items: GatewayEventRowDto[] = rows.map((r) => ({
      ...r,
      status: r.status as GatewayEventStatusValue | null,
      schoolName: r.schoolId ? (name.get(r.schoolId) ?? null) : null,
      stuck: (r.status === "PROCESSING" || r.status === "RECEIVED") && !!r.lastAttemptAt && r.lastAttemptAt < stuckBefore,
    }));
    return { items, total, page, pageSize: PAGE_SIZE, counts: { failed, stuck } };
  }

  /** Re-dispatch one FAILED (or stuck) event through the webhook's own dispatcher. */
  @RunsPrivileged()
  async replay(p: Principal, id: string): Promise<GatewayEventRowDto> {
    const db = this.db();
    const ev = await db.gatewayEvent.findFirst({ where: { id }, select: { id: true, gateway: true, eventType: true, payload: true, status: true } });
    if (!ev) throw new NotFoundException("Event not found");
    if (ev.status === null) throw new BadRequestException("This event is evidence only (mobile money, or recorded before the inbox) — it cannot be replayed");
    if (ev.gateway !== "PAYSTACK" && ev.gateway !== "STRIPE") throw new BadRequestException(`No dispatcher for ${ev.gateway}`);
    if (!(await this.events.claim(id))) {
      throw new ConflictException("Only a FAILED event, or one stuck mid-processing for ten minutes, can be replayed — this one is processed or being processed now");
    }
    let ok = true;
    let reason: string | null = null;
    try {
      if (ev.gateway === "PAYSTACK") await this.paystack.dispatchPaystack(ev.payload as unknown as PaystackEvent);
      else await this.stripe.dispatch(ev.payload as unknown as StripeEvent);
    } catch (err) {
      ok = false;
      reason = String((err as Error)?.message ?? err);
    }
    await this.events.finish(id, ok, reason);
    // IN a transaction (the operator's audit trail, written through the same
    // privileged client this replay reads with): `record` without one logs and
    // DROPS the row, so an operator replaying a payment left no trace.
    await db.$transaction((tx) =>
      this.audit.record(
        {
          actorId: p.userId,
          action: "fee.gateway_event.replay",
          entity: "gateway_event",
          entityId: id,
          schoolId: p.schoolId,
          metadata: { gateway: ev.gateway, eventType: ev.eventType, outcome: ok ? "PROCESSED" : "FAILED", reason },
        },
        tx as unknown as TenantTx,
      ),
    );
    // This row's state after the replay — what the screen redraws.
    const row = await db.gatewayEvent.findFirstOrThrow({
      where: { id },
      select: {
        id: true, gateway: true, eventType: true, reference: true, schoolId: true, status: true, attemptCount: true,
        receivedAt: true, lastAttemptAt: true, processedAt: true, failureReason: true,
      },
    });
    const school = row.schoolId ? await db.school.findFirst({ where: { id: row.schoolId }, select: { name: true } }) : null;
    return { ...row, status: row.status as GatewayEventStatusValue | null, schoolName: school?.name ?? null, stuck: false };
  }
}
