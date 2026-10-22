// =============================================================================
// Games nobody closed are closed — by their own rules, and only those
// =============================================================================
// Nothing ever ended a duel nobody joined, a ring stuck waiting for secrets, or
// a class race a teacher walked away from; they stayed live for ever, filling
// the hub's "open duels" with last term's lobbies. The hourly sweep closes them
// through each module's own end-of-game path. This drives it on real Postgres
// across every rule — and, as importantly, every case it must LEAVE alone.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "stale-games-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { PrismaClient, prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { RaceService } from "../../src/game/race.service";
import { GameEventsService } from "../../src/game/game-events.service";
import { StaleGameService } from "../../src/game/stale-game.service";
import { GameService } from "../../src/game/game.service";
import { RingService } from "../../src/game/ring.service";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;
const SYSTEM = "00000000-0000-0000-0000-000000000000";

d("the stale-game sweep (real Postgres)", () => {
  let admin: Pool;
  let privileged: PrismaClient;
  let svc: StaleGameService;
  const events = new GameEventsService();
  const S = randomUUID();
  const T = randomUUID();
  const P1 = randomUUID();
  const P2 = randomUUID();
  const P3 = randomUUID();
  const ids: Record<string, string> = {};
  const COMP_OVER = randomUUID();
  const COMP_RUNNING = randomUUID();
  const CLOSED = ["staleDuelLobby", "staleRingSetup", "staleRaceLobby", "staleRaceActive", "tourneyRaceOver", "duelStalled", "ring3Stalled", "ring2Stalled"];

  /** A game row, aged `hoursAgo`. */
  const game = async (name: string, mode: string, status: string, hoursAgo: number, extra: { competitionId?: string; startedHoursAgo?: number; target?: string } = {}) => {
    const id = randomUUID();
    ids[name] = id;
    await admin.query(
      `INSERT INTO game (id,"schoolId","difficultyLength","createdById",status,mode,"createdAt","startedAt","competitionId","targetSecret","updatedAt")
       VALUES ($1,$2,4,$3,$4::"GameStatus",$5::"GameMode", now() - make_interval(hours => $6),
               CASE WHEN $7::int IS NULL THEN NULL ELSE now() - make_interval(hours => $7::int) END, $8, $9, now())`,
      [id, S, T, status, mode, hoursAgo, extra.startedHoursAgo ?? null, extra.competitionId ?? null, extra.target ?? null],
    );
    return id;
  };
  const seat = (gameId: string, userId: string, secret: string | null = null) =>
    admin.query(`INSERT INTO game_player (id,"schoolId","gameId","userId",secret,"updatedAt") VALUES (gen_random_uuid(),$1,$2,$3,$4,now())`, [S, gameId, userId, secret]);
  /** A player seat with a known id (rings need targets wired to each other). */
  const seatAs = async (gameId: string, userId: string, targetId: string | null = null) => {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO game_player (id,"schoolId","gameId","userId",secret,"targetId","updatedAt") VALUES ($1,$2,$3,$4,'4321',$5,now())`,
      [id, S, gameId, userId, targetId],
    );
    return id;
  };
  const guessAt = (gameId: string, guesserId: string, targetId: string, hoursAgo: number) =>
    admin.query(
      `INSERT INTO guess (id,"schoolId","gameId","guesserId","targetId",value,dead,wounded,"createdAt") VALUES (gen_random_uuid(),$1,$2,$3,$4,'1234',1,1, now() - make_interval(hours => $5))`,
      [S, gameId, guesserId, targetId, hoursAgo],
    );
  /** Point the turn at `playerId`, started `hoursAgo`. */
  const turn = (gameId: string, playerId: string, hoursAgo: number | null) =>
    admin.query(
      `UPDATE game SET "currentTurnPlayerId" = $2, "turnStartedAt" = CASE WHEN $3::int IS NULL THEN NULL ELSE now() - make_interval(hours => $3::int) END WHERE id = $1`,
      [gameId, playerId, hoursAgo],
    );
  const players = ids;
  const state = async (name: string) =>
    (await admin.query(`SELECT status::text AS status, "targetSecret", "winnerPlayerId", "finishedAt" FROM game WHERE id = $1`, [ids[name]])).rows[0];

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    privileged = new PrismaClient({ datasources: { db: { url: ADMIN_URL! } } });
    await admin.query(`INSERT INTO school (id,name,slug,"updatedAt") VALUES ($1,'Stale',$2,now())`, [S, `stale-${S.slice(0, 8)}`]);
    for (const u of [T, P1, P2, P3]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,'U','x',now())`, [u, S, `${u}@stale.test`]);
    }
    await admin.query(
      `INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,'system@stale.test','System','x',now()) ON CONFLICT (id) DO NOTHING`,
      [SYSTEM, S],
    );
    for (const [id, endHours] of [[COMP_OVER, -2], [COMP_RUNNING, 48]] as const) {
      await admin.query(
        `INSERT INTO competition (id,"schoolId",type,name,"difficultyLength",status,"startAt","endAt","createdById","updatedAt")
         VALUES ($1,$2,'RACE_TOURNAMENT','Cup',4,'ACTIVE', now() - interval '3 days', now() + make_interval(hours => $3), $4, now())`,
        [id, S, endHours, T],
      );
    }

    // Closed by the sweep:
    await seat(await game("staleDuelLobby", "DUEL", "LOBBY", 30), P1, "1234");
    await seat(await game("staleRingSetup", "RING", "SETUP", 30), P1, "1234");
    await game("staleRaceLobby", "RACE", "LOBBY", 30, { target: "5678" });
    const running = await game("staleRaceActive", "RACE", "ACTIVE", 40, { startedHoursAgo: 30, target: "5678" });
    await seat(running, P1);
    await seat(running, P2);
    await admin.query(
      `INSERT INTO game_result (id,"schoolId","gameId","userId",rank,"guessCount",outcome,"updatedAt") VALUES (gen_random_uuid(),$1,$2,$3,1,5,'WON',now())`,
      [S, running, P1],
    );
    await game("tourneyRaceOver", "RACE", "ACTIVE", 50, { competitionId: COMP_OVER, startedHoursAgo: 50, target: "9012" });

    // Mid-game and stalled for a day — the player whose turn it is forfeits:
    // a duel: P2 guessed 30 h ago, and P1 has not answered since.
    const duel = await game("duelStalled", "DUEL", "ACTIVE", 60, { startedHoursAgo: 50 });
    players.duelP1 = await seatAs(duel, P1);
    players.duelP2 = await seatAs(duel, P2);
    await guessAt(duel, players.duelP2, players.duelP1, 30);
    await turn(duel, players.duelP1, null);
    // a ring of three, P1's turn standing 30 h: P1 out, play passes on.
    const ring3 = await game("ring3Stalled", "RING", "ACTIVE", 60, { startedHoursAgo: 50 });
    players.r3a = randomUUID(); players.r3b = randomUUID(); players.r3c = randomUUID();
    for (const [id, user, target] of [[players.r3a, P1, players.r3b], [players.r3b, P2, players.r3c], [players.r3c, P3, players.r3a]]) {
      await admin.query(`INSERT INTO game_player (id,"schoolId","gameId","userId",secret,"targetId","updatedAt") VALUES ($1,$2,$3,$4,'4321',$5,now())`, [id, S, ring3, user, target]);
    }
    await turn(ring3, players.r3a, 30);
    // a ring of two, P1's turn standing 30 h: P1 out, P2 is the last one standing.
    const ring2 = await game("ring2Stalled", "RING", "ACTIVE", 60, { startedHoursAgo: 50 });
    players.r2a = randomUUID(); players.r2b = randomUUID();
    for (const [id, user, target] of [[players.r2a, P1, players.r2b], [players.r2b, P2, players.r2a]]) {
      await admin.query(`INSERT INTO game_player (id,"schoolId","gameId","userId",secret,"targetId","updatedAt") VALUES ($1,$2,$3,$4,'4321',$5,now())`, [id, S, ring2, user, target]);
    }
    await turn(ring2, players.r2a, 30);

    // Left alone:
    await game("freshDuelLobby", "DUEL", "LOBBY", 2);
    // A duel started long ago whose last move was an hour ago: still being played.
    const live = await game("duelRecentMove", "DUEL", "ACTIVE", 300, { startedHoursAgo: 290 });
    players.liveP1 = await seatAs(live, P1);
    players.liveP2 = await seatAs(live, P2);
    await guessAt(live, players.liveP2, players.liveP1, 1);
    await turn(live, players.liveP1, null);
    await game("freshRaceActive", "RACE", "ACTIVE", 5, { startedHoursAgo: 3, target: "1111" });
    await game("tourneyRaceRunning", "RACE", "ACTIVE", 60, { competitionId: COMP_RUNNING, startedHoursAgo: 60, target: "2222" });
    await game("finishedLongAgo", "DUEL", "FINISHED", 900);

    const tenant = new PrismaTenantService();
    svc = new StaleGameService(
      { client: privileged } as never,
      tenant as never,
      new AuditLogService() as never,
      new RaceService(tenant as never, new AuditLogService() as never, events),
      new GameService(tenant as never, new AuditLogService() as never, { afterMatchFinished: jest.fn() } as never, events),
      new RingService(tenant as never, new AuditLogService() as never, events),
      events,
    );
  });

  afterAll(async () => {
    for (const t of ["audit_log", "game_result", "game_player", "game", "competition"]) {
      await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [S]);
    }
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1 AND id <> $2`, [S, SYSTEM]);
    await admin.query(`DELETE FROM "user" WHERE id = $1 AND "schoolId" = $2`, [SYSTEM, S]).catch(() => undefined);
    await admin.query(`DELETE FROM school WHERE id = $1`, [S]).catch(() => undefined);
    await admin.end();
    await privileged.$disconnect();
    await prisma.$disconnect();
  });

  it("closes what is stale, by each mode's own rule, and says what it did", async () => {
    const nudged: string[] = [];
    const off = events.onChanged((id) => nudged.push(id));
    const r = await svc.sweep("MANUAL");
    off();
    // Other suites' leftovers in the shared test DB may be swept too; this
    // school's outcomes are asserted on its own rows below.
    expect(r.failed).toBe(0);
    expect(r.lobbiesClosed).toBeGreaterThanOrEqual(2);
    expect(r.racesAbandoned).toBeGreaterThanOrEqual(1);
    expect(r.racesFinished).toBeGreaterThanOrEqual(2);
    expect(r.duelsForfeited).toBeGreaterThanOrEqual(1);
    expect(r.ringTurnsForfeited).toBeGreaterThanOrEqual(2);

    // A duel nobody joined and a ring stuck in setup: ABANDONED, secrets gone.
    for (const n of ["staleDuelLobby", "staleRingSetup"]) {
      expect(await state(n)).toMatchObject({ status: "ABANDONED" });
      const secrets = (await admin.query(`SELECT secret FROM game_player WHERE "gameId" = $1`, [ids[n]])).rows;
      expect(secrets.every((x: { secret: string | null }) => x.secret === null)).toBe(true);
    }
    // A race never started: ABANDONED, target cleared.
    expect(await state("staleRaceLobby")).toMatchObject({ status: "ABANDONED", targetSecret: null });
    // A race left running: FINISHED, the winner KEPT, target cleared.
    const fin = await state("staleRaceActive");
    expect(fin).toMatchObject({ status: "FINISHED", targetSecret: null });
    expect(fin.winnerPlayerId).not.toBeNull();
    expect((await admin.query(`SELECT count(*)::int AS n FROM game_result WHERE "gameId" = $1`, [ids.staleRaceActive])).rows[0].n).toBe(1);
    // A tournament race whose tournament ended: finished, and so is the tournament.
    expect(await state("tourneyRaceOver")).toMatchObject({ status: "FINISHED" });
    expect((await admin.query(`SELECT status::text AS s FROM competition WHERE id = $1`, [COMP_OVER])).rows[0].s).toBe("FINISHED");
    // Live screens are nudged for every game closed — and for none left alone.
    const closed = CLOSED.map((n) => ids[n]);
    for (const id of closed) expect(nudged).toContain(id);
    for (const n of ["freshDuelLobby", "duelRecentMove", "freshRaceActive", "tourneyRaceRunning"]) expect(nudged).not.toContain(ids[n]);
  });

  it("a duel left mid-game is forfeited by the player whose turn it was; the opponent wins", async () => {
    expect(await state("duelStalled")).toMatchObject({ status: "FINISHED", winnerPlayerId: players.duelP2 });
    const results = (await admin.query(`SELECT "userId", outcome::text AS outcome, rank FROM game_result WHERE "gameId" = $1 ORDER BY rank`, [ids.duelStalled])).rows;
    expect(results).toEqual([
      { userId: P2, outcome: "WON", rank: 1 },
      { userId: P1, outcome: "FORFEIT", rank: 2 },
    ]);
    const secrets = (await admin.query(`SELECT secret FROM game_player WHERE "gameId" = $1`, [ids.duelStalled])).rows;
    expect(secrets.every((x: { secret: string | null }) => x.secret === null)).toBe(true);
  });

  it("a ring's stalled turn eliminates that player and play passes on — with a fresh clock", async () => {
    // The clock's age is measured IN SQL: the column is `timestamp without time
    // zone` holding UTC, and the pg driver would parse it in the runner's local
    // zone (an hour out in Lagos) — a fact about the test, not the ring.
    const ring = (await admin.query(
      `SELECT status::text AS status, "currentTurnPlayerId", extract(epoch FROM (now() AT TIME ZONE 'UTC') - "turnStartedAt")::int AS "ageSec" FROM game WHERE id = $1`,
      [ids.ring3Stalled],
    )).rows[0];
    expect(ring.status).toBe("ACTIVE");
    expect(ring.currentTurnPlayerId).toBe(players.r3b);
    expect(ring.ageSec).toBeLessThan(600);
    const out = (await admin.query(`SELECT eliminated FROM game_player WHERE id = $1`, [players.r3a])).rows[0];
    expect(out.eliminated).toBe(true);
    // The ring re-closed: whoever targeted P1 now targets P1's target.
    expect((await admin.query(`SELECT "targetId" FROM game_player WHERE id = $1`, [players.r3c])).rows[0].targetId).toBe(players.r3b);
    expect((await admin.query(`SELECT outcome::text AS o, "userId" FROM game_result WHERE "gameId" = $1`, [ids.ring3Stalled])).rows).toEqual([{ o: "FORFEIT", userId: P1 }]);
  });

  it("a ring of two whose stalled turn is forfeited ends, and the last one standing wins", async () => {
    expect(await state("ring2Stalled")).toMatchObject({ status: "FINISHED", winnerPlayerId: players.r2b });
  });

  it("leaves alone what is fresh, still being played, in a running tournament, or already over", async () => {
    expect(await state("freshDuelLobby")).toMatchObject({ status: "LOBBY" });
    expect(await state("duelRecentMove")).toMatchObject({ status: "ACTIVE" });
    expect(await state("freshRaceActive")).toMatchObject({ status: "ACTIVE", targetSecret: "1111" });
    expect(await state("tourneyRaceRunning")).toMatchObject({ status: "ACTIVE", targetSecret: "2222" });
    expect((await admin.query(`SELECT status::text AS s FROM competition WHERE id = $1`, [COMP_RUNNING])).rows[0].s).toBe("ACTIVE");
    expect(await state("finishedLongAgo")).toMatchObject({ status: "FINISHED" });
  });

  it("audits every close to SYSTEM, in the game's own school", async () => {
    const rows = (await admin.query(
      `SELECT "entityId", "actorId", metadata FROM audit_log WHERE "schoolId" = $1 AND action = 'game.expire'`, [S],
    )).rows as Array<{ entityId: string; actorId: string; metadata: { to: string } }>;
    const closed = CLOSED.map((n) => ids[n]);
    expect(rows.map((r) => r.entityId).sort()).toEqual(closed.sort());
    expect(rows.every((r) => r.actorId === SYSTEM)).toBe(true);
  });

  it("a second run finds nothing more of this school's to close", async () => {
    await svc.sweep("MANUAL");
    const n = (await admin.query(`SELECT count(*)::int AS n FROM audit_log WHERE "schoolId" = $1 AND action = 'game.expire'`, [S])).rows[0].n;
    // The three-player ring's NEXT turn started fresh: nothing more is due yet.
    expect(n).toBe(CLOSED.length);
  });

  it("closing a race the sweep already finished changes nothing — one close, not two", async () => {
    // `finishRace` is a CLAIM now (only an open race is finished), so the sweep,
    // a teacher's "end race" and a third winner cannot all close one race.
    const race = await game("closedTwice", "RACE", "ACTIVE", 40, { startedHoursAgo: 30, target: "3333" });
    await svc.sweep("MANUAL");
    const first = await state("closedTwice");
    expect(first).toMatchObject({ status: "FINISHED" });
    const races = new RaceService(new PrismaTenantService() as never, new AuditLogService() as never, events);
    const second = await new PrismaTenantService().runAsTenant({ schoolId: S, userId: T }, (tx) => races.closeStaleRaceInTx(tx, race, "ACTIVE"));
    expect(second).toBeNull();
    expect((await state("closedTwice")).finishedAt).toEqual(first.finishedAt);
  });
});
