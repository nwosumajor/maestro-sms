// =============================================================================
// SENT TWICE, ACTED ON ONCE — the replay guard for actions saved offline.
// =============================================================================
// A device that loses its connection saves an action (a register, a gate scan,
// a clock-in) and sends it when the network returns, carrying an
// `Idempotency-Key` it generated when the action was taken. The connection can
// drop AFTER the server acted and before the device heard back; the device then
// sends again. Without this, that resend is a second scan, a second clock-in, a
// second "your child was absent" to a family.
//
// So the key is CLAIMED before the work runs (a unique row per person), and the
// outcome is stored with it:
//   - a resend of a FINISHED action returns the first outcome, without acting;
//   - a resend while the first is still running is told to try again shortly
//     (409 with code IDEMPOTENCY_IN_PROGRESS — the ONE 409 a device retries),
//     never run in parallel;
//   - a REFUSAL (4xx — a closed term, a wrong kiosk code, a closed clock-in
//     window) is an outcome too, and is returned again rather than re-decided,
//     so the device can show it — and a wrong kiosk code is not counted again
//     towards the lock-out each time the device resends it;
//   - a failure worth retrying (5xx, the database busy, a 429 lock-out that
//     will lift, a 408) RELEASES the claim, so the resend can act.
// No key, no change: every route behaves exactly as before for an online
// request that does not send one.
//
// Rows are a working record, cleared after 30 days by the retention sweep.
// =============================================================================
import {
  BadRequestException,
  CallHandler,
  ConflictException,
  ExecutionContext,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NestInterceptor,
} from "@nestjs/common";
import { Prisma } from "@sms/db";
import { Observable, from, of, throwError } from "rxjs";
import { catchError, mergeMap } from "rxjs/operators";
import { TENANT_DATABASE, type Principal, type TenantDatabase } from "../integrity/integrity.foundation";

/** Same shape the payment checkout already accepts for its own key. */
export const IDEMPOTENCY_KEY_SHAPE = /^[A-Za-z0-9_-]{8,100}$/;
/** The body `code` of the one 409 that means "still running — send again later". */
export const IDEMPOTENCY_IN_PROGRESS = "IDEMPOTENCY_IN_PROGRESS";
/** Headers the outbox sends beside the key, for the admin report only. */
export const OFFLINE_RECORDED_AT_HEADER = "x-offline-recorded-at";
export const OFFLINE_LABEL_HEADER = "x-offline-label";
const LABEL_MAX = 120;
/** A recorded moment older than this is not believed (the report's window is 30 days). */
const RECORDED_MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000;
const RECORDED_MAX_SKEW_MS = 5 * 60 * 1000;

/**
 * What the device says about the item, for the REPORT. Never trusted for any
 * decision — each route judges the moment from its own validated body
 * (`occurredAt`) — so a bad value is dropped to null rather than refused:
 * a mis-set label must never stop a register from being saved.
 */
export function offlineReportFields(
  headers: Record<string, string | string[] | undefined>,
  nowMs: number = Date.now(),
): { recordedAt: Date | null; label: string | null } {
  const one = (h: string) => {
    const v = headers[h];
    return (Array.isArray(v) ? v[0] : v)?.trim() || undefined;
  };
  let recordedAt: Date | null = null;
  const at = one(OFFLINE_RECORDED_AT_HEADER);
  if (at && /^\d{1,15}$/.test(at)) {
    const ms = Number(at);
    if (ms <= nowMs + RECORDED_MAX_SKEW_MS && ms >= nowMs - RECORDED_MAX_AGE_MS) recordedAt = new Date(ms);
  }
  let label: string | null = null;
  const raw = one(OFFLINE_LABEL_HEADER);
  if (raw) {
    try {
      // Sent URI-encoded (a header is ASCII; a class may be "JSS 1 — Ọ̀mọ").
      // Control characters are stripped: this is shown on an admin page.
      const decoded = decodeURIComponent(raw);
      let clean = "";
      for (const ch of decoded) {
        const c = ch.charCodeAt(0);
        clean += c < 0x20 || c === 0x7f ? " " : ch;
      }
      const text = clean.replace(/\s+/g, " ").trim();
      label = text ? text.slice(0, LABEL_MAX) : null;
    } catch {
      label = null;
    }
  }
  return { recordedAt, label };
}

/** A 4xx that is a FINAL answer (stored and replayed), not a passing condition. */
const isFinalRefusal = (status: number) => status >= 400 && status < 500 && status !== 408 && status !== 429;

type Req = { headers: Record<string, string | string[] | undefined>; principal?: Principal; method: string; route?: { path?: string } };
type Res = { statusCode: number; status: (n: number) => unknown };

@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  private readonly logger = new Logger(IdempotencyInterceptor.name);

  constructor(@Inject(TENANT_DATABASE) private readonly db: TenantDatabase) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = ctx.switchToHttp().getRequest<Req>();
    const res = ctx.switchToHttp().getResponse<Res>();
    const raw = req.headers["idempotency-key"];
    const key = (Array.isArray(raw) ? raw[0] : raw)?.trim();
    if (!key) return next.handle();
    if (!IDEMPOTENCY_KEY_SHAPE.test(key)) {
      return throwError(() => new BadRequestException("Idempotency-Key must be 8–100 letters, digits, - or _"));
    }
    const p = req.principal;
    if (!p) return next.handle(); // the guard has already refused anybody unauthenticated
    const tctx = { schoolId: p.schoolId, userId: p.userId };
    const route = `${req.method} ${req.route?.path ?? ""}`.slice(0, 200);
    const report = offlineReportFields(req.headers);

    return from(this.claim(tctx, key, route, report)).pipe(
      mergeMap((prior) => {
        if (prior) {
          // Already decided: give back exactly what the first attempt got.
          if (prior.httpStatus >= 400) {
            return throwError(() => new HttpException(prior.response ?? { message: "Refused" }, prior.httpStatus));
          }
          res.status(prior.httpStatus);
          return of(prior.response);
        }
        return next.handle().pipe(
          mergeMap((body) => from(this.finish(tctx, key, res.statusCode, body)).pipe(mergeMap(() => of(body)))),
          catchError((err: unknown) => {
            const status = err instanceof HttpException ? err.getStatus() : 500;
            // A refusal is an outcome: store it so a resend is told the same.
            // Anything else (5xx, a lost connection to the database) releases
            // the claim, so the resend can act.
            const settle = isFinalRefusal(status)
                ? this.finish(tctx, key, status, (err as HttpException).getResponse())
                : this.release(tctx, key);
            return from(settle).pipe(mergeMap(() => throwError(() => err)));
          }),
        );
      }),
    );
  }

  /** Claim the key. Returns the stored outcome when it was already decided. */
  private async claim(
    tctx: { schoolId: string; userId: string },
    key: string,
    route: string,
    report: { recordedAt: Date | null; label: string | null } = { recordedAt: null, label: null },
  ): Promise<{ httpStatus: number; response: unknown } | null> {
    try {
      await this.db.runAsTenant(tctx, (tx) =>
        tx.offlineSubmission.create({
          data: { schoolId: tctx.schoolId, userId: tctx.userId, key, route, status: "PENDING", recordedAt: report.recordedAt, label: report.label },
        }),
      );
      return null;
    } catch (e) {
      if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")) throw e;
      const prior = await this.db.runAsTenant(tctx, (tx) =>
        tx.offlineSubmission.findFirst({ where: { userId: tctx.userId, key }, select: { status: true, httpStatus: true, response: true } }),
      );
      if (!prior || prior.status !== "DONE" || prior.httpStatus == null) {
        throw new ConflictException({
          statusCode: 409,
          code: IDEMPOTENCY_IN_PROGRESS,
          message: "This was already sent and is still being processed — it will be retried shortly.",
        });
      }
      return { httpStatus: prior.httpStatus, response: prior.response };
    }
  }

  private async finish(tctx: { schoolId: string; userId: string }, key: string, httpStatus: number, body: unknown): Promise<void> {
    try {
      await this.db.runAsTenant(tctx, (tx) =>
        tx.offlineSubmission.updateMany({
          where: { userId: tctx.userId, key },
          data: { status: "DONE", httpStatus, response: (body ?? null) as Prisma.InputJsonValue },
        }),
      );
    } catch (e) {
      // The action itself is done; failing to RECORD the outcome only means a
      // resend is told "still processing" until the 30-day sweep. Logged.
      this.logger.warn(`idempotency outcome not stored for ${key}: ${String(e)}`);
    }
  }

  private async release(tctx: { schoolId: string; userId: string }, key: string): Promise<void> {
    try {
      await this.db.runAsTenant(tctx, (tx) => tx.offlineSubmission.deleteMany({ where: { userId: tctx.userId, key, status: "PENDING" } }));
    } catch (e) {
      this.logger.warn(`idempotency claim not released for ${key}: ${String(e)}`);
    }
  }
}
