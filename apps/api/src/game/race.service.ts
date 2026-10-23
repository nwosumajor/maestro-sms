// =============================================================================
// RaceService — SMS Class Race + cross-class tournament (spec §5, build step 5)
// =============================================================================
// Category 2: a teacher opens a race for ONE class around a single shared target
// secret; every enrolled student races in PARALLEL (no turns) to crack it, and
// the FIRST THREE to score N dead win (1st/2nd/3rd). A principal can schedule a
// cross-class tournament: one race PER class (each its OWN freshly-generated
// target) with combined, time-independent standings (spec §5 resolved rules).
//
// Reuses the duel tables (Game mode RACE / GamePlayer / Guess / GameResult) +
// Competition(type RACE_TOURNAMENT) for grouping — no new tables, so RLS is the
// existing game/competition/standing policies. A RACE never goes through
// GameService (no turns/opponents); this service owns its whole lifecycle.
//
// Security model (CLAUDE.md + spec §9):
//   - Tenant isolation: schoolId from the JWT on every row; RLS backstops.
//   - Relationship scoping: teacher opens/starts/ends only races for THEIR class
//     (ClassTeacher); only ENROLLED students may join/guess; school-wide staff
//     (principal/school_admin/super_admin) may operate school-wide. 404-not-403.
//   - Server authority: the shared target is server-only (Game.targetSecret),
//     NEVER serialized — not even to the host; scoring, finish order and the
//     top-3 are computed here; clients are display-only. A racer sees ONLY their
//     own guesses; others' in-progress guesses are never exposed.
//   - Anti-abuse: guesses are rate-limited per racer (spec §5).
//   - Every mutation is audit-logged (Golden Rule #5 — minors' game telemetry).
// =============================================================================

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { classIdsTaughtBy, teachesClass } from "../common/teaches";
import {
  computeRaceStandings,
  generateSecret,
  isDifficultyLength,
  isWin,
  score,
  validate,
  type RaceFinish,
} from "@sms/game-engine";
import type {
  RaceDto,
  RaceFinisherDto,
  RaceGuessDto,
  RaceStandingDto,
  RaceSummaryDto,
  RaceTournamentDto,
} from "@sms/types";
import { randomInt } from "node:crypto";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
  type TenantTx,
} from "../integrity/integrity.foundation";
import { effectiveGameSettings } from "./game-settings.util";
import { GameEventsService } from "./game-events.service";

const SCHOOL_WIDE_ROLES = new Set(["school_admin", "principal"]);
/** First N finishers who win (spec §5: 1st/2nd/3rd places). */
const WINNERS = 3;

@Injectable()
export class RaceService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    // In-process "game changed" pub/sub — the /ws/watch gateway re-reads the
    // RLS-scoped, viewer-redacted race view on each nudge (§10 live push).
    private readonly events: GameEventsService,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }
  private isSchoolWide(p: Principal): boolean {
    return p.roles.some((r) => SCHOOL_WIDE_ROLES.has(r));
  }

  /**
   * Run a mutation, then announce the changed race AFTER the tx commits so a
   * subscriber that re-reads always observes the persisted state. `id` is the
   * race id when known up front; for `openRace` it's derived from the result.
   */
  private async withEmit<T>(
    p: Principal,
    id: string | null,
    fn: (tx: TenantTx) => Promise<T>,
  ): Promise<T> {
    const out = await this.db.runAsTenant(this.ctx(p), fn);
    const raceId = id ?? (out as { id?: string }).id ?? null;
    if (raceId) this.events.emitChanged(raceId);
    // Every race mutation can move the hub's race list — opened, joined (the
    // seat count), started, ended — so the school's lobby is nudged with it.
    this.events.emitLobbyChanged(p.schoolId);
    return out;
  }

  // --- class race lifecycle ----------------------------------------------
  /** Teacher (own class) / school staff opens a race; target is set server-side. */
  async openRace(
    p: Principal,
    input: { classId: string; difficultyLength?: number; targetSecret?: string },
  ): Promise<RaceDto> {
    return this.withEmit(p, null, async (tx) => {
      const settings = await this.settings(tx, p.schoolId);
      if (!settings.gamesEnabled) {
        throw new ForbiddenException("Games are disabled for your school");
      }
      await this.assertTeacherOfClass(tx, p, input.classId);
      const difficultyLength = input.difficultyLength ?? settings.defaultDifficulty;
      if (!isDifficultyLength(difficultyLength)) {
        throw new BadRequestException("difficultyLength must be 4, 5, or 6");
      }
      // SECURITY: a host-supplied target is validated; otherwise a CSPRNG-backed
      // random secret — never predictable, never echoed back.
      const target = input.targetSecret
        ? input.targetSecret
        : generateSecret(difficultyLength, () => randomInt(0, 1_000_000) / 1_000_000);
      if (!validate(target, difficultyLength)) {
        throw new BadRequestException(`target must be ${difficultyLength} distinct digits 0-9`);
      }
      const race = await tx.game.create({
        data: {
          schoolId: p.schoolId,
          mode: "RACE",
          difficultyLength,
          status: "LOBBY",
          createdById: p.userId,
          classId: input.classId,
          targetSecret: target,
        },
      });
      await this.log(tx, p, "race.open", race.id, { classId: input.classId });
      return this.buildRaceView(tx, race.id, p.userId);
    });
  }

  /** An enrolled student joins the race lobby. */
  async joinRace(p: Principal, raceId: string): Promise<RaceDto> {
    return this.withEmit(p, raceId, async (tx) => {
      const race = await this.requireRace(tx, raceId);
      if (race.status !== "LOBBY") throw new ConflictException("Race is not open to join");
      await this.assertEnrolled(tx, p, race.classId);
      const existing = await tx.gamePlayer.findFirst({ where: { gameId: raceId, userId: p.userId } });
      if (existing) throw new ConflictException("You are already in this race");
      await tx.gamePlayer.create({ data: { schoolId: p.schoolId, gameId: raceId, userId: p.userId } });
      await this.log(tx, p, "race.join", raceId);
      return this.buildRaceView(tx, raceId, p.userId);
    });
  }

  /** Host starts the race: everyone's clock starts now (spec §5 own-start). */
  async startRace(p: Principal, raceId: string): Promise<RaceDto> {
    return this.withEmit(p, raceId, async (tx) => {
      const race = await this.requireRace(tx, raceId);
      await this.assertTeacherOfClass(tx, p, race.classId);
      if (race.status !== "LOBBY") throw new ConflictException("Race is not in the lobby");
      const count = await tx.gamePlayer.count({ where: { gameId: raceId } });
      if (count < 1) throw new BadRequestException("no participants have joined");
      await tx.game.update({
        where: { id: raceId },
        data: { status: "ACTIVE", startedAt: new Date() },
      });
      await this.log(tx, p, "race.start", raceId, { participants: count });
      return this.buildRaceView(tx, raceId, p.userId);
    });
  }

  /**
   * Submit a guess against the shared target. Returns ONLY the caller's own score
   * ({ dead, wounded }). Server-authoritative: validates, rate-limits, scores via
   * the engine, records the guess, and on a crack records the finish + rank.
   */
  async guess(
    p: Principal,
    raceId: string,
    value: string,
  ): Promise<{ dead: number; wounded: number }> {
    return this.withEmit(p, raceId, async (tx) => {
      const race = await this.requireRace(tx, raceId);
      const me = await this.requireParticipant(tx, raceId, p.userId);
      if (race.status !== "ACTIVE") throw new ConflictException("Race is not in play");
      // One guess at a time per racer (F16's sibling): the "already finished"
      // and rate-limit checks below are read-then-write, so concurrent guesses
      // all passed them. The racer's own row, not the race — racers do not
      // wait on each other.
      await tx.$executeRaw`SELECT id FROM "game_player" WHERE id = ${me.id}::uuid FOR UPDATE`;
      // Already cracked it → no further guesses (their finish is locked in).
      const already = await tx.gameResult.findFirst({ where: { gameId: raceId, userId: p.userId } });
      if (already) throw new ConflictException("You have already finished this race");
      if (!validate(value, race.difficultyLength)) {
        throw new BadRequestException(`guess must be ${race.difficultyLength} distinct digits 0-9`);
      }
      // Anti-abuse: reject scripted rapid-fire (spec §5).
      const last = await tx.guess.findFirst({
        where: { gameId: raceId, guesserId: me.id },
        orderBy: { createdAt: "desc" },
      });
      const rateLimitMs = (await this.settings(tx, p.schoolId)).guessRateLimitMs;
      if (last && Date.now() - last.createdAt.getTime() < rateLimitMs) {
        throw new HttpException("Slow down — too many guesses", HttpStatus.TOO_MANY_REQUESTS);
      }

      const result = score(value, race.targetSecret as string);
      // A race guess has no opponent player; targetId mirrors the guesser (the
      // shared target is the Game, not another GamePlayer). Column is not an FK.
      await tx.guess.create({
        data: {
          schoolId: p.schoolId,
          gameId: raceId,
          guesserId: me.id,
          targetId: me.id,
          value,
          dead: result.dead,
          wounded: result.wounded,
        },
      });
      await this.log(tx, p, "race.guess", raceId, { dead: result.dead, wounded: result.wounded });

      if (isWin(result, race.difficultyLength)) {
        await this.recordFinish(tx, race, me.id, p.userId);
      }
      return { dead: result.dead, wounded: result.wounded };
    });
  }

  /** Host ends the race early; current finishers keep their ranks. */
  async endRace(p: Principal, raceId: string): Promise<RaceDto> {
    return this.withEmit(p, raceId, async (tx) => {
      const race = await this.requireRace(tx, raceId);
      await this.assertTeacherOfClass(tx, p, race.classId);
      if (race.status === "FINISHED" || race.status === "ABANDONED") {
        throw new ConflictException("Race is already over");
      }
      if (!(await this.finishRace(tx, race))) throw new ConflictException("Race is already over");
      await this.log(tx, p, "race.end", raceId);
      return this.buildRaceView(tx, raceId, p.userId);
    });
  }

  // --- reads --------------------------------------------------------------
  async getRace(p: Principal, raceId: string): Promise<RaceDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const race = await this.requireRace(tx, raceId);
      await this.assertCanViewRace(tx, p, race);
      return this.buildRaceView(tx, raceId, p.userId);
    });
  }

  /**
   * List joinable/active races the caller can see (discover-and-join). Relationship
   * scoped exactly like the per-race view: school-wide staff see every open race;
   * a teacher sees races for classes they teach; a student sees races for classes
   * they're enrolled in (so they can find one to join), plus any they've joined.
   * Only LOBBY/ACTIVE races are listed; no target or guesses ever cross the wire.
   */
  async listRaces(p: Principal): Promise<RaceSummaryDto[]> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      // RAW, with mode and status as LITERALS, for the reason `listOpenGames`
      // gives: through Prisma these read every game the school had ever played
      // (167 ms at ten years) to find the few still live. Stated as literals
      // they walk `game_live_idx` (migration 20270627000000).
      type LiveRace = {
        id: string; classId: string | null; difficultyLength: number; status: string;
        startedAt: Date | null; competitionId: string | null; createdAt: Date;
      };
      let races: LiveRace[];
      if (this.isSchoolWide(p)) {
        races = await tx.$queryRaw<LiveRace[]>`
          SELECT g.id, g."classId", g."difficultyLength", g.status::text AS status, g."startedAt", g."competitionId", g."createdAt"
            FROM game g
           WHERE g.mode = 'RACE' AND g.status IN ('LOBBY', 'ACTIVE')
           ORDER BY g."createdAt" DESC
           LIMIT 50`;
      } else {
        const [taught, enrolled] = await Promise.all([
          classIdsTaughtBy(tx, p.userId),
          tx.enrollment.findMany({ where: { studentId: p.userId }, select: { classId: true } }),
        ]);
        const classIds = [...new Set([...taught, ...enrolled.map((e) => e.classId)])];
        // "Plus any they've joined" is an EXISTS against the caller's own seats,
        // asked only of the live races. It used to read EVERY seat the caller
        // had ever held and send them back as an id list — a list that grows
        // with every game a pupil plays, through a table with no index on the
        // player, so each read scanned every seat in the school (~1M at ten
        // years). `game_player_school_user_idx` bounds it to the pupil's own
        // seats: 1.3 ms for 2,000 of them.
        races = await tx.$queryRaw<LiveRace[]>`
          SELECT g.id, g."classId", g."difficultyLength", g.status::text AS status, g."startedAt", g."competitionId", g."createdAt"
            FROM game g
           WHERE g.mode = 'RACE' AND g.status IN ('LOBBY', 'ACTIVE')
             AND (g."classId" = ANY(${classIds}::uuid[])
                  OR EXISTS (SELECT 1 FROM game_player gp WHERE gp."gameId" = g.id AND gp."userId" = ${p.userId}::uuid))
           ORDER BY g."createdAt" DESC
           LIMIT 50`;
      }
      if (races.length === 0) return [];

      const raceIds = races.map((r) => r.id);
      const classIdsForNames = [
        ...new Set(races.map((r) => r.classId).filter((c): c is string => !!c)),
      ];
      const [counts, mySeats, classes] = await Promise.all([
        tx.gamePlayer.groupBy({ by: ["gameId"], where: { gameId: { in: raceIds } }, _count: { _all: true } }),
        tx.gamePlayer.findMany({ where: { gameId: { in: raceIds }, userId: p.userId }, select: { gameId: true } }),
        tx.class.findMany({ where: { id: { in: classIdsForNames } }, select: { id: true, name: true } }),
      ]);
      const countByGame = new Map(counts.map((c) => [c.gameId, c._count._all]));
      const joinedSet = new Set(mySeats.map((s) => s.gameId));
      const nameByClass = new Map(classes.map((c) => [c.id, c.name]));

      return races.map((r) => ({
        id: r.id,
        classId: r.classId,
        className: r.classId ? nameByClass.get(r.classId) ?? null : null,
        difficultyLength: r.difficultyLength,
        status: r.status as RaceSummaryDto["status"],
        startedAt: r.startedAt,
        participantCount: countByGame.get(r.id) ?? 0,
        joined: joinedSet.has(r.id),
        tournamentId: r.competitionId,
        createdAt: r.createdAt,
      }));
    });
  }

  // --- cross-class tournament (principal/school_admin) --------------------
  async openTournament(
    p: Principal,
    input: { name: string; classIds: string[]; difficultyLength?: number; startAt: string; endAt: string },
  ): Promise<RaceTournamentDto> {
    const name = (input.name ?? "").trim();
    if (!name) throw new BadRequestException("name is required");
    const classIds = [...new Set(input.classIds ?? [])];
    if (classIds.length < 1) throw new BadRequestException("at least one class is required");
    const startAt = new Date(input.startAt);
    const endAt = new Date(input.endAt);
    if (Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime())) {
      throw new BadRequestException("startAt/endAt must be valid dates");
    }
    if (endAt <= startAt) throw new BadRequestException("endAt must be after startAt");

    const view = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const settings = await this.settings(tx, p.schoolId);
      if (!settings.gamesEnabled) {
        throw new ForbiddenException("Games are disabled for your school");
      }
      const difficultyLength = input.difficultyLength ?? settings.defaultDifficulty;
      if (!isDifficultyLength(difficultyLength)) {
        throw new BadRequestException("difficultyLength must be 4, 5, or 6");
      }
      // Every class must be in the caller's school (RLS filters the lookup).
      const classes = await tx.class.findMany({ where: { id: { in: classIds } }, select: { id: true } });
      if (classes.length !== classIds.length) {
        throw new BadRequestException("all classes must be in your school");
      }
      const comp = await tx.competition.create({
        data: {
          schoolId: p.schoolId,
          type: "RACE_TOURNAMENT",
          name,
          difficultyLength,
          status: "ACTIVE",
          startAt,
          endAt,
          createdById: p.userId,
        },
      });
      // One race PER class, EACH with its own freshly-generated target (spec §5:
      // never a single shared target across classes — unfair and leak-prone).
      for (const classId of classIds) {
        await tx.game.create({
          data: {
            schoolId: p.schoolId,
            mode: "RACE",
            difficultyLength,
            status: "LOBBY",
            createdById: p.userId,
            classId,
            competitionId: comp.id,
            targetSecret: generateSecret(difficultyLength, () => randomInt(0, 1_000_000) / 1_000_000),
          },
        });
      }
      await this.log(tx, p, "race.tournament.open", comp.id, { classes: classIds.length });
      return this.buildTournamentView(tx, comp.id);
    });
    // It opened one race per class and announced none of them: the hub's race
    // list stayed as it was until somebody reloaded. Nudge the lobby (and the
    // tournament's own watchers) after the commit, like every other race write.
    this.events.emitChanged(view.id);
    this.events.emitLobbyChanged(p.schoolId);
    return view;
  }

  async getTournament(p: Principal, tournamentId: string): Promise<RaceTournamentDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      await this.requireTournament(tx, tournamentId);
      return this.buildTournamentView(tx, tournamentId);
    });
  }

  // =========================================================================
  // internals
  // =========================================================================
  /** Record a racer's crack: rank by finish order, elapsed from race start. */
  private async recordFinish(
    tx: TenantTx,
    race: { id: string; schoolId: string; startedAt: Date | null; competitionId: string | null },
    playerId: string,
    userId: string,
  ): Promise<void> {
    // Serialize finish recording: race mode is PARALLEL guessing by design, so
    // two racers cracking in the same instant is expected load. The row lock
    // makes rank = count+1 atomic — no duplicate podium ranks, and the
    // first-3-decided end condition fires exactly once.
    await tx.$executeRaw`SELECT id FROM "game" WHERE id = ${race.id}::uuid FOR UPDATE`;
    const finishersSoFar = await tx.gameResult.count({ where: { gameId: race.id } });
    const rank = finishersSoFar + 1;
    const guessCount = await tx.guess.count({ where: { gameId: race.id, guesserId: playerId } });
    const elapsedMs = race.startedAt ? Math.max(0, Date.now() - race.startedAt.getTime()) : 0;
    await tx.gameResult.create({
      data: { schoolId: race.schoolId, gameId: race.id, userId, rank, guessCount, elapsedMs, outcome: "WON" },
    });
    // First three decided, or everyone has cracked → the race is over (spec §5).
    const participants = await tx.gamePlayer.count({ where: { gameId: race.id } });
    if (rank >= WINNERS || rank >= participants) {
      await this.finishRace(tx, race);
    }
  }

  private async finishRace(
    tx: TenantTx,
    race: { id: string; competitionId: string | null },
  ): Promise<boolean> {
    const first = await tx.gameResult.findFirst({ where: { gameId: race.id, rank: 1 } });
    let winnerPlayerId: string | null = null;
    if (first) {
      const pl = await tx.gamePlayer.findFirst({ where: { gameId: race.id, userId: first.userId } });
      winnerPlayerId = pl?.id ?? null;
    }
    // Retention: clear the target once the race is over (server-only, §10).
    // A CLAIM, not a blind write: a race can now be closed by a teacher, by its
    // third winner, or by the stale-game sweep, and two of those can meet. Only
    // a race still open is finished; whoever arrives second changes nothing and
    // is told so (false), rather than re-finishing it.
    const claimed = await tx.game.updateMany({
      where: { id: race.id, status: { in: ["LOBBY", "ACTIVE"] } },
      data: { status: "FINISHED", finishedAt: new Date(), winnerPlayerId, targetSecret: null },
    });
    if (claimed.count === 0) return false;
    if (race.competitionId) await this.maybeFinishTournament(tx, race.competitionId);
    return true;
  }

  /**
   * Close a race nobody closed — the stale-game sweep's door into the race
   * lifecycle, so a race left open ends exactly as a teacher's "end race" would.
   *
   * ACTIVE -> FINISHED through `finishRace`: whoever cracked the target keeps
   * their place, the target is cleared, and a tournament whose last race this
   * was is finished. LOBBY (never started) -> ABANDONED: nobody played, so there
   * is no result to keep; the target is cleared all the same.
   *
   * The state is RE-READ here, in the closing transaction: the sweep chose this
   * race from a scan that is already stale, and a teacher may have started or
   * ended it since. A race that is no longer what the sweep saw is left alone.
   * Both closes are CLAIMS (`finishRace` and the abandon below update only a
   * race still open), so a teacher ending it at the same moment and the sweep
   * cannot both close it: the second changes nothing.
   */
  async closeStaleRaceInTx(tx: TenantTx, raceId: string, expected: "LOBBY" | "ACTIVE"): Promise<"FINISHED" | "ABANDONED" | null> {
    const race = await tx.game.findFirst({
      where: { id: raceId, mode: "RACE" },
      select: { id: true, status: true, competitionId: true },
    });
    if (!race || race.status !== expected) return null;
    if (expected === "ACTIVE") return (await this.finishRace(tx, race)) ? "FINISHED" : null;
    const claimed = await tx.game.updateMany({
      where: { id: raceId, status: "LOBBY" },
      data: { status: "ABANDONED", finishedAt: new Date(), targetSecret: null },
    });
    if (claimed.count === 0) return null;
    if (race.competitionId) await this.maybeFinishTournament(tx, race.competitionId);
    return "ABANDONED";
  }

  private async maybeFinishTournament(tx: TenantTx, competitionId: string): Promise<void> {
    const races = await tx.game.findMany({ where: { competitionId }, select: { status: true } });
    if (races.every((g) => g.status === "FINISHED" || g.status === "ABANDONED")) {
      await tx.competition.update({ where: { id: competitionId }, data: { status: "FINISHED" } });
    }
  }

  // --- helpers ------------------------------------------------------------
  /** The school's effective game settings (row merged over platform defaults). */
  private async settings(tx: TenantTx, schoolId: string) {
    return effectiveGameSettings(await tx.gameSettings.findFirst({ where: { schoolId } }));
  }

  // --- scoping helpers (mirror AttendanceService; 404 not 403) ------------
  private async assertTeacherOfClass(tx: TenantTx, p: Principal, classId: string | null) {
    if (!classId) throw new NotFoundException("Race not found");
    const cls = await tx.class.findFirst({ where: { id: classId }, select: { id: true } });
    if (!cls) throw new NotFoundException("Class not found");
    if (this.isSchoolWide(p)) return;
    const teaches = (await teachesClass(tx, p.userId, classId) ? { id: "" } : null);
    if (!teaches) throw new NotFoundException("Class not found");
  }

  private async assertEnrolled(tx: TenantTx, p: Principal, classId: string | null) {
    if (!classId) throw new NotFoundException("Race not found");
    if (this.isSchoolWide(p)) return;
    const enrolled = await tx.enrollment.findFirst({
      where: { status: "ACTIVE", classId, studentId: p.userId },
      select: { id: true },
    });
    if (!enrolled) throw new NotFoundException("Race not found");
  }

  private async assertCanViewRace(
    tx: TenantTx,
    p: Principal,
    race: { id: string; classId: string | null },
  ) {
    if (this.isSchoolWide(p)) return;
    // A participant can always see their own race.
    const seat = await tx.gamePlayer.findFirst({ where: { gameId: race.id, userId: p.userId } });
    if (seat) return;
    if (race.classId) {
      const teaches = (await teachesClass(tx, p.userId, race.classId) ? { id: "" } : null);
      if (teaches) return;
      const enrolled = await tx.enrollment.findFirst({
        where: { status: "ACTIVE", classId: race.classId, studentId: p.userId },
        select: { id: true },
      });
      if (enrolled) return;
    }
    throw new NotFoundException("Race not found");
  }

  private async requireRace(tx: TenantTx, raceId: string) {
    const race = await tx.game.findFirst({ where: { id: raceId, mode: "RACE" } });
    if (!race) throw new NotFoundException("Race not found");
    return race;
  }

  private async requireParticipant(tx: TenantTx, raceId: string, userId: string) {
    const me = await tx.gamePlayer.findFirst({ where: { gameId: raceId, userId } });
    if (!me) throw new NotFoundException("Race not found"); // relationship scope, not 403
    return me;
  }

  private async requireTournament(tx: TenantTx, id: string) {
    const comp = await tx.competition.findFirst({ where: { id, type: "RACE_TOURNAMENT" } });
    if (!comp) throw new NotFoundException("Tournament not found");
    return comp;
  }

  private async displayName(tx: TenantTx, userId: string): Promise<string> {
    const u = await tx.user.findFirst({ where: { id: userId }, select: { name: true } });
    return u?.name ?? "Player";
  }

  /** Build the viewer-redacted race view. SECURITY: target never exposed; only
   *  the viewer's OWN guesses are returned; the leaderboard is finishers only. */
  private async buildRaceView(tx: TenantTx, raceId: string, viewerUserId: string): Promise<RaceDto> {
    const race = await this.requireRace(tx, raceId);
    const players = await tx.gamePlayer.findMany({ where: { gameId: raceId } });
    const results = await tx.gameResult.findMany({ where: { gameId: raceId }, orderBy: { rank: "asc" } });
    const me = players.find((pl) => pl.userId === viewerUserId) ?? null;

    let yourGuesses: RaceGuessDto[] = [];
    if (me) {
      const gs = await tx.guess.findMany({
        where: { gameId: raceId, guesserId: me.id },
        orderBy: { createdAt: "asc" },
      });
      yourGuesses = gs.map((g) => ({ value: g.value, dead: g.dead, wounded: g.wounded, createdAt: g.createdAt }));
    }
    const mine = results.find((r) => r.userId === viewerUserId);
    const yourFinish = mine
      ? { rank: mine.rank, guessCount: mine.guessCount, elapsedMs: mine.elapsedMs ?? 0 }
      : null;

    const leaderboard: RaceFinisherDto[] = [];
    for (const r of results) {
      leaderboard.push({
        userId: r.userId,
        displayName: await this.displayName(tx, r.userId),
        rank: r.rank,
        guessCount: r.guessCount,
        elapsedMs: r.elapsedMs ?? 0,
      });
    }
    const winnerUserId = results.find((r) => r.rank === 1)?.userId ?? null;

    return {
      id: race.id,
      classId: race.classId,
      difficultyLength: race.difficultyLength,
      status: race.status as RaceDto["status"],
      startedAt: race.startedAt,
      finishedAt: race.finishedAt,
      participantCount: players.length,
      you: me?.id ?? null,
      yourGuesses,
      yourFinish,
      leaderboard,
      winnerUserId,
      tournamentId: race.competitionId,
    };
  }

  private async buildTournamentView(tx: TenantTx, competitionId: string): Promise<RaceTournamentDto> {
    const comp = await this.requireTournament(tx, competitionId);
    const races = await tx.game.findMany({
      where: { competitionId },
      orderBy: { createdAt: "asc" },
    });

    const perClass: RaceTournamentDto["perClass"] = [];
    const allFinishes: RaceFinish[] = [];
    const classByUser = new Map<string, string>(); // userId → classRaceId (one each)
    for (const race of races) {
      const results = await tx.gameResult.findMany({ where: { gameId: race.id } });
      const finishes: RaceFinish[] = results.map((r) => ({
        userId: r.userId,
        guessCount: r.guessCount,
        elapsedMs: r.elapsedMs ?? 0,
      }));
      const ranked = computeRaceStandings(finishes);
      const standings: RaceStandingDto[] = [];
      for (const row of ranked) {
        standings.push({
          userId: row.userId,
          displayName: await this.displayName(tx, row.userId),
          classRaceId: race.id,
          guessCount: row.guessCount,
          elapsedMs: row.elapsedMs,
          rank: row.rank,
        });
      }
      perClass.push({ classRaceId: race.id, classId: race.classId, standings });
      for (const f of finishes) {
        allFinishes.push(f);
        classByUser.set(f.userId, race.id);
      }
    }

    const combinedRanked = computeRaceStandings(allFinishes);
    const combined: RaceStandingDto[] = [];
    for (const row of combinedRanked) {
      combined.push({
        userId: row.userId,
        displayName: await this.displayName(tx, row.userId),
        classRaceId: classByUser.get(row.userId) ?? "",
        guessCount: row.guessCount,
        elapsedMs: row.elapsedMs,
        rank: row.rank,
      });
    }

    return {
      id: comp.id,
      name: comp.name,
      difficultyLength: comp.difficultyLength,
      status: comp.status as RaceTournamentDto["status"],
      startAt: comp.startAt,
      endAt: comp.endAt,
      classRaceIds: races.map((r) => r.id),
      combined,
      perClass,
    };
  }

  private async log(
    tx: TenantTx,
    p: Principal,
    action: string,
    entityId: string,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record(
      { actorId: p.userId, action, entity: "race", entityId, schoolId: p.schoolId, metadata },
      tx,
    );
  }
}
