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
  const ids: Record<string, string> = {};
  const COMP_OVER = randomUUID();
  const COMP_RUNNING = randomUUID();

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
  const state = async (name: string) =>
    (await admin.query(`SELECT status::text AS status, "targetSecret", "winnerPlayerId", "finishedAt" FROM game WHERE id = $1`, [ids[name]])).rows[0];

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    privileged = new PrismaClient({ datasources: { db: { url: ADMIN_URL! } } });
    await admin.query(`INSERT INTO school (id,name,slug,"updatedAt") VALUES ($1,'Stale',$2,now())`, [S, `stale-${S.slice(0, 8)}`]);
    for (const u of [T, P1, P2]) {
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

    // Left alone:
    await game("freshDuelLobby", "DUEL", "LOBBY", 2);
    await game("duelMidGame", "DUEL", "ACTIVE", 300, { startedHoursAgo: 290 });
    await game("freshRaceActive", "RACE", "ACTIVE", 5, { startedHoursAgo: 3, target: "1111" });
    await game("tourneyRaceRunning", "RACE", "ACTIVE", 60, { competitionId: COMP_RUNNING, startedHoursAgo: 60, target: "2222" });
    await game("finishedLongAgo", "DUEL", "FINISHED", 900);

    const tenant = new PrismaTenantService();
    svc = new StaleGameService(
      { client: privileged } as never,
      tenant as never,
      new AuditLogService() as never,
      new RaceService(tenant as never, new AuditLogService() as never, events),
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
    const closed = ["staleDuelLobby", "staleRingSetup", "staleRaceLobby", "staleRaceActive", "tourneyRaceOver"].map((n) => ids[n]);
    for (const id of closed) expect(nudged).toContain(id);
    for (const n of ["freshDuelLobby", "duelMidGame", "freshRaceActive", "tourneyRaceRunning"]) expect(nudged).not.toContain(ids[n]);
  });

  it("leaves alone what is fresh, mid-game, in a running tournament, or already over", async () => {
    expect(await state("freshDuelLobby")).toMatchObject({ status: "LOBBY" });
    expect(await state("duelMidGame")).toMatchObject({ status: "ACTIVE" });
    expect(await state("freshRaceActive")).toMatchObject({ status: "ACTIVE", targetSecret: "1111" });
    expect(await state("tourneyRaceRunning")).toMatchObject({ status: "ACTIVE", targetSecret: "2222" });
    expect((await admin.query(`SELECT status::text AS s FROM competition WHERE id = $1`, [COMP_RUNNING])).rows[0].s).toBe("ACTIVE");
    expect(await state("finishedLongAgo")).toMatchObject({ status: "FINISHED" });
  });

  it("audits every close to SYSTEM, in the game's own school", async () => {
    const rows = (await admin.query(
      `SELECT "entityId", "actorId", metadata FROM audit_log WHERE "schoolId" = $1 AND action = 'game.expire'`, [S],
    )).rows as Array<{ entityId: string; actorId: string; metadata: { to: string } }>;
    const closed = ["staleDuelLobby", "staleRingSetup", "staleRaceLobby", "staleRaceActive", "tourneyRaceOver"].map((n) => ids[n]);
    expect(rows.map((r) => r.entityId).sort()).toEqual(closed.sort());
    expect(rows.every((r) => r.actorId === SYSTEM)).toBe(true);
  });

  it("a second run finds nothing more of this school's to close", async () => {
    await svc.sweep("MANUAL");
    const n = (await admin.query(`SELECT count(*)::int AS n FROM audit_log WHERE "schoolId" = $1 AND action = 'game.expire'`, [S])).rows[0].n;
    expect(n).toBe(5);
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
