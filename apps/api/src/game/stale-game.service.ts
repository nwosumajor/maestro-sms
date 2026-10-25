// =============================================================================
// Stale games — closing what nobody closed
// =============================================================================
// Nothing ever ended a duel nobody joined, a ring whose players never set their
// secrets, or a class race a teacher opened and walked away from. Each stayed
// LOBBY / SETUP / ACTIVE for ever: the games hub's "open duels" filled with
// lobbies from last term, and the LIVE set the hub reads (`game_live_idx`) grew
// with the school's age instead of with what is actually being played.
//
// What is closed, and how — always by the module's OWN end-of-game path, so a
// swept game ends exactly as a person ending it would:
//   - a DUEL or RING never started (LOBBY or SETUP) for STALE_LOBBY_HOURS
//     -> ABANDONED, secrets cleared (as the host's withdraw / a moderator's end);
//   - a class RACE still in its lobby for STALE_RACE_HOURS -> ABANDONED;
//   - a class RACE running STALE_RACE_HOURS after it started -> FINISHED through
//     `finishRace`, so whoever cracked the target keeps their place;
//   - a TOURNAMENT race once its tournament's `endAt` has passed, by the same two
//     rules — the principal chose that window, not this file.
//   - a DUEL or RING in play whose current turn has stood STALE_TURN_HOURS ->
//     the player whose turn it is FORFEITS (spec §4: a player who will not take
//     their turn forfeits). A duel finishes and the opponent wins; in a ring that
//     player is eliminated and play passes on, one stalled turn per run.
// League and knockout matches are NOT touched: their overdue sweep owns them.
//
// The scan is PRIVILEGED and cross-tenant, but it only FINDS. Every close runs
// inside the game's own school (`runAsTenant`, as SYSTEM), re-checks the state
// it is about to change, and is audited there. One school failing does not stop
// the fleet; it is named, and counted in `failed`.
// =============================================================================

import { Inject, Injectable, Logger } from "@nestjs/common";
import { Prisma } from "@sms/db";
import { AUDIT_LOG_SERVICE, TENANT_DATABASE, type TenantDatabase, type TenantTx } from "../integrity/integrity.foundation";
import type { AuditLogService } from "../foundation/audit-log.service";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import { SYSTEM_ACTOR_ID } from "../billing/billing.constants";
import { RaceService } from "./race.service";
import { GameService } from "./game.service";
import { RingService } from "./ring.service";
import { GameEventsService } from "./game-events.service";
import { STALE_GAME_BATCH, STALE_LOBBY_HOURS, STALE_RACE_HOURS, STALE_TURN_HOURS } from "./stale-game.constants";

import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
export type StaleGameResult = {
  /** Duels and rings that never started, now ABANDONED. */
  lobbiesClosed: number;
  /** Races that were running, now FINISHED with their results kept. */
  racesFinished: number;
  /** Races that never started, now ABANDONED. */
  racesAbandoned: number;
  /** Duels left mid-game, forfeited by the player whose turn it was. */
  duelsForfeited: number;
  /** Ring turns left standing, forfeited by the player whose turn it was. */
  ringTurnsForfeited: number;
  /** Chosen by the scan but changed before the close reached them (started, ended) — left alone. */
  changedMeanwhile: number;
  /** Games in schools whose close failed; retried next run. */
  failed: number;
  /** Stale games still waiting beyond this run's cap. */
  backlog: number;
  skipped?: boolean;
};

type Candidate = { id: string; schoolId: string; mode: string; status: string; competitionId: string | null };

const EMPTY: StaleGameResult = {
  lobbiesClosed: 0, racesFinished: 0, racesAbandoned: 0, duelsForfeited: 0, ringTurnsForfeited: 0,
  changedMeanwhile: 0, failed: 0, backlog: 0,
};
type Outcome = "LOBBY_CLOSED" | "FINISHED" | "ABANDONED" | "DUEL_FORFEITED" | "RING_TURN_FORFEITED";

@Injectable()
export class StaleGameService {
  private readonly logger = new Logger("StaleGames");

  constructor(
    private readonly privileged: PrivilegedDatabaseService,
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly races: RaceService,
    private readonly duels: GameService,
    private readonly rings: RingService,
    private readonly events: GameEventsService,
  ) {}

  /**
   * What is stale, as ONE predicate — the page and the backlog count draw from
   * it, so the count describes the set the page is taken from. Every status is a
   * LITERAL, so the live branches read `game_live_idx` and the SETUP branch
   * `game_setup_idx`. Every game taken leaves the predicate (its status
   * changes), so the cap advances.
   */
  private stale(now: Date): Prisma.Sql {
    const lobbyCutoff = new Date(now.getTime() - STALE_LOBBY_HOURS * 3_600_000);
    const raceCutoff = new Date(now.getTime() - STALE_RACE_HOURS * 3_600_000);
    const turnCutoff = this.turnCutoff(now);
    return Prisma.sql`
      FROM game g
      LEFT JOIN competition c ON c.id = g."competitionId"
     WHERE (g.mode IN ('DUEL', 'RING') AND g.status = 'LOBBY' AND g."createdAt" < ${lobbyCutoff})
        OR (g.mode IN ('DUEL', 'RING') AND g.status = 'SETUP' AND g."createdAt" < ${lobbyCutoff})
        OR (g.mode = 'RACE' AND g."competitionId" IS NULL AND g.status = 'LOBBY' AND g."createdAt" < ${raceCutoff})
        OR (g.mode = 'RACE' AND g."competitionId" IS NULL AND g.status = 'ACTIVE'
            AND COALESCE(g."startedAt", g."createdAt") < ${raceCutoff})
        OR (g.mode = 'RACE' AND g."competitionId" IS NOT NULL AND g.status IN ('LOBBY', 'ACTIVE') AND c."endAt" < ${now})
        OR (g.mode = 'DUEL' AND g.status = 'ACTIVE' AND g."competitionId" IS NULL
            AND COALESCE((SELECT max(gu."createdAt") FROM guess gu WHERE gu."schoolId" = g."schoolId" AND gu."gameId" = g.id),
                         g."startedAt", g."createdAt") < ${turnCutoff})
        OR (g.mode = 'RING' AND g.status = 'ACTIVE'
            AND COALESCE(g."turnStartedAt", g."startedAt", g."createdAt") < ${turnCutoff})`;
  }

  private turnCutoff(now: Date): Date {
    return new Date(now.getTime() - STALE_TURN_HOURS * 3_600_000);
  }

  @RunsPrivileged({ timeoutMs: 600_000 })
  async sweep(trigger: "SCHEDULED" | "MANUAL" = "SCHEDULED"): Promise<StaleGameResult> {
    const client = this.privileged.client;
    if (!client) {
      this.logger.warn("Stale-game sweep requested but no privileged DB — skipping. No game was closed.");
      return { ...EMPTY, skipped: true };
    }
    const now = new Date();
    const due = this.stale(now);
    const rows = await client.$queryRaw<Candidate[]>(Prisma.sql`
      SELECT g.id, g."schoolId", g.mode::text AS mode, g.status::text AS status, g."competitionId"
      ${due}
      ORDER BY g."createdAt" ASC, g.id ASC
      LIMIT ${STALE_GAME_BATCH}`);
    if (rows.length === 0) return { ...EMPTY };
    const result: StaleGameResult = { ...EMPTY };
    if (rows.length === STALE_GAME_BATCH) {
      const [{ n }] = await client.$queryRaw<Array<{ n: number }>>(Prisma.sql`SELECT count(*)::int AS n ${due}`);
      result.backlog = Math.max(0, n - rows.length);
    }

    const bySchool = new Map<string, Candidate[]>();
    for (const r of rows) bySchool.set(r.schoolId, [...(bySchool.get(r.schoolId) ?? []), r]);
    const closed: string[] = [];
    for (const [schoolId, games] of bySchool) {
      try {
        const outcomes = await this.db.runAsTenant({ schoolId, userId: SYSTEM_ACTOR_ID }, async (tx) => {
          const out: Array<{ id: string; outcome: Outcome | null }> = [];
          for (const g of games) {
            const closed = await this.close(tx, g, now);
            const outcome = closed?.outcome ?? null;
            if (outcome) {
              await this.audit.record(
                {
                  actorId: SYSTEM_ACTOR_ID,
                  action: "game.expire",
                  entity: "game",
                  entityId: g.id,
                  schoolId,
                  metadata: {
                    mode: g.mode,
                    from: g.status,
                    to: outcome === "LOBBY_CLOSED" || outcome === "ABANDONED" ? "ABANDONED" : outcome === "FINISHED" ? "FINISHED" : "FORFEIT",
                    ...(closed?.forfeiterUserId ? { forfeiterUserId: closed.forfeiterUserId } : {}),
                    trigger,
                  },
                },
                tx,
              );
            }
            out.push({ id: g.id, outcome });
          }
          return out;
        });
        for (const o of outcomes) {
          if (o.outcome === "LOBBY_CLOSED") result.lobbiesClosed++;
          else if (o.outcome === "FINISHED") result.racesFinished++;
          else if (o.outcome === "ABANDONED") result.racesAbandoned++;
          else if (o.outcome === "DUEL_FORFEITED") result.duelsForfeited++;
          else if (o.outcome === "RING_TURN_FORFEITED") result.ringTurnsForfeited++;
          else result.changedMeanwhile++;
          if (o.outcome) closed.push(o.id);
        }
      } catch (e) {
        // One school must not end the fleet's sweep — but it must be NAMED and
        // COUNTED, or a run that skipped it reads like a clean one.
        result.failed += games.length;
        this.logger.error(`stale-game sweep failed for school ${schoolId} (${games.length} games): ${(e as Error).message}`);
      }
    }
    // Live screens learn AFTER the commit, as every other close does — and each
    // affected school's hub, whose open lists just shrank.
    for (const id of closed) this.events.emitChanged(id);
    for (const schoolId of new Set(rows.filter((r) => closed.includes(r.id)).map((r) => r.schoolId))) {
      this.events.emitLobbyChanged(schoolId);
    }

    const total = result.lobbiesClosed + result.racesFinished + result.racesAbandoned + result.duelsForfeited + result.ringTurnsForfeited;
    if (total > 0 || result.failed > 0 || trigger === "MANUAL") {
      this.logger.log(
        `stale games (${trigger}): ${result.lobbiesClosed} lobbies closed, ${result.racesFinished} races finished, ` +
          `${result.racesAbandoned} races abandoned, ${result.duelsForfeited} duels forfeited, ` +
          `${result.ringTurnsForfeited} ring turns forfeited` +
          (result.changedMeanwhile ? `, ${result.changedMeanwhile} changed meanwhile (left)` : "") +
          (result.failed ? `, ${result.failed} failed` : "") +
          (result.backlog ? `, ${result.backlog} still queued` : ""),
      );
    }
    return result;
  }

  /** Close ONE stale game by its module's own rule; null if it changed since the scan. */
  private async close(tx: TenantTx, g: Candidate, now: Date): Promise<{ outcome: Outcome; forfeiterUserId?: string } | null> {
    if (g.mode === "RACE") {
      if (g.status !== "LOBBY" && g.status !== "ACTIVE") return null;
      const r = await this.races.closeStaleRaceInTx(tx, g.id, g.status);
      return r ? { outcome: r } : null;
    }
    // In play: the player whose turn it is forfeits (the module re-checks the stall).
    if (g.status === "ACTIVE") {
      if (g.mode === "DUEL") {
        const f = await this.duels.forfeitStalledDuelInTx(tx, g.id, this.turnCutoff(now));
        return f ? { outcome: "DUEL_FORFEITED", forfeiterUserId: f.forfeiterUserId } : null;
      }
      const f = await this.rings.forfeitStalledTurnInTx(tx, g.id, this.turnCutoff(now));
      return f ? { outcome: "RING_TURN_FORFEITED", forfeiterUserId: f.forfeiterUserId } : null;
    }
    // A duel or ring that never started: exactly what the host's withdraw and a
    // moderator's end write — ABANDONED, no turn, secrets cleared. A CLAIM on
    // the unstarted states, so a game that started since is not touched.
    const claimed = await tx.game.updateMany({
      where: { id: g.id, status: { in: ["LOBBY", "SETUP"] } },
      data: { status: "ABANDONED", currentTurnPlayerId: null, turnStartedAt: null, finishedAt: new Date() },
    });
    if (claimed.count === 0) return null;
    await tx.gamePlayer.updateMany({ where: { gameId: g.id }, data: { secret: null } });
    return { outcome: "LOBBY_CLOSED" };
  }
}
