import { Injectable } from "@nestjs/common";
import { prisma, readPrisma } from "@sms/db";
import type {
  TenantContext,
  TenantDatabase,
  TenantTx,
} from "../integrity/integrity.foundation";
import { ReplicaRouterService, SINGLE_DATABASE_ROUTER } from "./replica-router.service";

/**
 * Both RLS GUCs in ONE statement. They were two, and this runs at the start of
 * EVERY tenant transaction — every authenticated request — so the second was a
 * whole extra database round trip, and a whole extra trip through Prisma's
 * client, on the hottest path in the API. `set_config(..., true)` is LOCAL to the
 * transaction either way; the values and their parameterisation are unchanged.
 */
async function setTenantGucs(
  tx: { $executeRaw: (q: TemplateStringsArray, ...v: unknown[]) => Promise<number> },
  ctx: TenantContext,
): Promise<void> {
  await tx.$executeRaw`SELECT set_config('app.current_school_id', ${ctx.schoolId}, true), set_config('app.current_user_id', ${ctx.userId}, true)`;
}

/**
 * Concrete TenantDatabase: opens a transaction and sets the request-scoped GUCs
 * RLS reads, so EVERY statement inside `fn` is tenant-isolated — including in the
 * BullMQ worker, which has no HTTP request. // SECURITY: this is the only path to
 * the DB; we never hand out a client without tenant context set.
 */
@Injectable()
export class PrismaTenantService implements TenantDatabase {
  // The default is the inert single-database router, which is what a test that
  // never configured a replica actually wants; Nest injects the real one.
  constructor(private readonly router: ReplicaRouterService = SINGLE_DATABASE_ROUTER) {}

  async runAsTenant<T>(
    ctx: TenantContext,
    fn: (tx: TenantTx) => Promise<T>,
    /** Per call, for a bulk write that must land whole or not at all — the same
     *  trade the read-only form documents below, made by the caller. */
    opts?: { timeoutMs?: number },
  ): Promise<T> {
    // WHETHER THIS TRANSACTION WROTE, asked inside it.
    //
    // Only a WRITE owes its author a fresh read, and most callers of this method
    // only read. `txid_current_if_assigned()` answers it exactly: Postgres
    // assigns a real transaction id the moment a transaction modifies anything,
    // and never for a pure read. Cheaper and more honest than guessing from the
    // method name, and it needs no cooperation from 100+ services.
    //
    // The whole block is skipped when no replica is configured, so a
    // single-database deployment pays nothing at all for this.
    let wrote = false;
    const out = await prisma.$transaction(async (tx) => {
      // set_config(..., true) => LOCAL to this transaction. Parameterized.
      await setTenantGucs(tx, ctx);
      const result = await fn(tx as unknown as TenantTx);
      if (this.router.configured) {
        const rows = (await tx.$queryRawUnsafe(
          "SELECT txid_current_if_assigned() IS NOT NULL AS wrote",
        )) as Array<{ wrote: boolean }>;
        wrote = rows[0]?.wrote === true;
      }
      return result;
    }, opts?.timeoutMs ? { timeout: opts.timeoutMs, maxWait: Math.min(opts.timeoutMs, 30_000) } : undefined);
    if (wrote && ctx.userId) {
      // AFTER the commit, on purpose. Read inside the transaction, the WAL
      // position would be from before our own commit record, and a replica that
      // had replayed exactly that far would still be missing this write — which
      // is the failure this exists to prevent, reintroduced one statement early.
      try {
        const rows = (await prisma.$queryRawUnsafe("SELECT pg_current_wal_lsn()::text AS lsn")) as Array<{ lsn: string }>;
        if (rows[0]?.lsn) await this.router.noteWrite(ctx.userId, rows[0].lsn);
      } catch {
        // Never fail a committed write because the bookkeeping for the NEXT read
        // did not happen. The cost of losing it is one possibly-stale read.
      }
    }
    return out;
  }

  /**
   * Read-only, replica-routed variant. Uses the read client (a replica when
   * `DATABASE_REPLICA_URL` is set, else the primary) and marks the transaction
   * READ ONLY so a stray write in a read path fails fast even on the primary
   * fallback. `SET TRANSACTION READ ONLY` must precede the first query, so it
   * runs before the GUC set_config calls.
   */
  async runAsTenantReadOnly<T>(
    ctx: TenantContext,
    fn: (tx: TenantTx) => Promise<T>,
    /**
     * How long this read may take. Prisma's interactive-transaction default is
     * FIVE SECONDS, which is right for anything a person is waiting on and
     * wrong for a bulk export.
     *
     * // GOTCHA: the whole-school ARCHIVE — the artifact that exists so a
     * school can still answer a question in ten years — could not be produced
     * by any school large enough to need one. Measured live on 173,701
     * attendance rows: `POST /privacy/archives` answered 500 after 5,033 ms
     * with "Transaction already closed". Every unit test passed, because a
     * fixture holds a handful of rows and the cap is a function of VOLUME.
     *
     * Granted per call rather than globally: a longer transaction holds a
     * snapshot open and blocks vacuum, so it is the caller who must decide
     * that the trade is worth it, not the default.
     */
    opts?: { timeoutMs?: number },
  ): Promise<T> {
    // The replica answers this read only if it is fit to AND has caught up with
    // anything this user has just written. Otherwise the primary does, which is
    // always correct and merely more loaded — the right direction to fail.
    const { replica } = await this.router.useReplica(ctx.userId ?? null);
    const client = replica ? readPrisma : prisma;
    return client.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
        await setTenantGucs(tx, ctx);
        return fn(tx as unknown as TenantTx);
      },
      opts?.timeoutMs
        ? // `maxWait` is how long to wait for a connection, `timeout` how long
          // the transaction may then run. Raising only the second would still
          // fail under load, waiting for a free connection.
          { timeout: opts.timeoutMs, maxWait: Math.min(opts.timeoutMs, 30_000) }
        : undefined,
    );
  }
}
