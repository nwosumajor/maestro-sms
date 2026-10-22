// =============================================================================
// The stale-game sweep reports what it did, and what it could not do
// =============================================================================
// A fleet sweep that catches per school does not throw, so a run that skipped a
// school reads exactly like one that did the fleet unless it COUNTS it — and a
// capped run that left thousands behind reads like one that emptied the queue
// unless it reports its BACKLOG on the same predicate its page used. These are
// the rules every sweep here keeps; this one is driven against doubles that
// answer the SQL it sends.
// =============================================================================

import { StaleGameService } from "../../src/game/stale-game.service";
import { STALE_GAME_BATCH } from "../../src/game/stale-game.constants";
import type { TenantContext, TenantTx } from "../../src/integrity/integrity.foundation";

type Cand = { id: string; schoolId: string; mode: string; status: string; competitionId: string | null };

function make(opts: { candidates: Cand[]; total?: number; failSchool?: string; claim?: (id: string) => boolean; noClient?: boolean }) {
  const sql: string[] = [];
  const client = opts.noClient
    ? null
    : {
        $queryRaw: jest.fn(async (q: { strings: string[] }) => {
          const text = q.strings.join("?");
          sql.push(text);
          if (/count\(\*\)/.test(text)) return [{ n: opts.total ?? opts.candidates.length }];
          return opts.candidates;
        }),
      };
  const audits: string[] = [];
  const tx = {
    game: {
      updateMany: jest.fn(async (a: { where: { id: string } }) => ({ count: (opts.claim ?? (() => true))(a.where.id) ? 1 : 0 })),
    },
    gamePlayer: { updateMany: jest.fn(async () => ({ count: 1 })) },
  } as unknown as TenantTx;
  const db = {
    runAsTenant: jest.fn(async <T,>(c: TenantContext, fn: (t: TenantTx) => Promise<T>) => {
      if (c.schoolId === opts.failSchool) throw new Error("connection reset");
      return fn(tx);
    }),
  };
  const races = {
    closeStaleRaceInTx: jest.fn(async (_tx: TenantTx, id: string, expected: string) =>
      (opts.claim ?? (() => true))(id) ? (expected === "ACTIVE" ? "FINISHED" : "ABANDONED") : null),
  };
  const nudged: string[] = [];
  const svc = new StaleGameService(
    { client } as never,
    db as never,
    { record: jest.fn(async (e: { entityId: string }) => audits.push(e.entityId)) } as never,
    races as never,
    { emitChanged: (id: string) => nudged.push(id) } as never,
  );
  return { svc, sql, audits, nudged, races, db };
}

const c = (id: string, schoolId: string, mode: string, status: string): Cand => ({ id, schoolId, mode, status, competitionId: null });

describe("the stale-game sweep", () => {
  it("counts each kind of close, audits each, and nudges only what it closed", async () => {
    const { svc, audits, nudged } = make({
      candidates: [c("d1", "A", "DUEL", "LOBBY"), c("r1", "A", "RING", "SETUP"), c("x1", "B", "RACE", "LOBBY"), c("x2", "B", "RACE", "ACTIVE")],
    });
    const r = await svc.sweep("SCHEDULED");
    expect(r).toMatchObject({ lobbiesClosed: 2, racesAbandoned: 1, racesFinished: 1, changedMeanwhile: 0, failed: 0, backlog: 0 });
    expect(audits.sort()).toEqual(["d1", "r1", "x1", "x2"]);
    expect(nudged.sort()).toEqual(["d1", "r1", "x1", "x2"]);
  });

  it("one school failing is NAMED in the count, and the rest of the fleet still closes", async () => {
    const { svc, nudged } = make({
      candidates: [c("d1", "A", "DUEL", "LOBBY"), c("d2", "A", "DUEL", "LOBBY"), c("d3", "B", "DUEL", "LOBBY")],
      failSchool: "A",
    });
    const r = await svc.sweep("SCHEDULED");
    expect(r.failed).toBe(2);
    expect(r.lobbiesClosed).toBe(1);
    expect(nudged).toEqual(["d3"]);
  });

  it("a game that started (or ended) since the scan is left alone, and counted as such", async () => {
    const { svc, audits, nudged } = make({
      candidates: [c("d1", "A", "DUEL", "LOBBY"), c("x1", "A", "RACE", "ACTIVE")],
      claim: (id) => id !== "x1",
    });
    const r = await svc.sweep("SCHEDULED");
    expect(r).toMatchObject({ lobbiesClosed: 1, racesFinished: 0, changedMeanwhile: 1 });
    expect(audits).toEqual(["d1"]);
    expect(nudged).toEqual(["d1"]);
  });

  it("reports the BACKLOG behind a full page, counted on the page's own predicate", async () => {
    const page = Array.from({ length: STALE_GAME_BATCH }, (_, i) => c(`g${i}`, "A", "DUEL", "LOBBY"));
    const { svc, sql } = make({ candidates: page, total: STALE_GAME_BATCH + 1_234 });
    const r = await svc.sweep("SCHEDULED");
    expect(r.backlog).toBe(1_234);
    const pageSql = sql.find((t) => /ORDER BY/.test(t))!;
    const countSql = sql.find((t) => /count\(\*\)/.test(t))!;
    const pred = (t: string) => t.slice(t.indexOf("FROM game g"), t.indexOf("c.\"endAt\" <") + 12);
    expect(pred(countSql)).toBe(pred(pageSql));
  });

  it("states every status as a literal the live and setup indexes can prove", async () => {
    const { svc, sql } = make({ candidates: [c("d1", "A", "DUEL", "LOBBY")] });
    await svc.sweep("SCHEDULED");
    const t = sql[0];
    expect(t).toMatch(/g\.status = 'LOBBY'/);
    expect(t).toMatch(/g\.status = 'SETUP'/);
    expect(t).toMatch(/g\.status = 'ACTIVE'/);
    expect(t).toMatch(/g\.status IN \('LOBBY', 'ACTIVE'\)/);
  });

  it("never touches a duel or ring that is mid-game", async () => {
    const { svc, sql } = make({ candidates: [] });
    await svc.sweep("SCHEDULED");
    // The duel/ring branches name only the unstarted states.
    const t = sql[0];
    for (const m of t.matchAll(/g\.mode IN \('DUEL', 'RING'\) AND g\.status = '([A-Z]+)'/g)) expect(["LOBBY", "SETUP"]).toContain(m[1]);
  });

  it("says it did nothing when the privileged DB is absent, instead of a quiet zero", async () => {
    const { svc } = make({ candidates: [], noClient: true });
    expect(await svc.sweep("SCHEDULED")).toMatchObject({ skipped: true, lobbiesClosed: 0 });
  });
});
