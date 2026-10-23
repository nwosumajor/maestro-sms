// =============================================================================
// The cap must limit the WORK, not the candidates
// =============================================================================
// lateFeeSweep read `take: 500` overdue invoices and then skipped the ones that
// already carried the marker — in Node, after the fetch. So the cap was spent
// on invoices that were already done. Once a school had 500 marked invoices the
// sweep re-read the same 500 every night, applied nothing, and returned
// feesApplied: 0, which reads exactly like "nothing was overdue".
//
// Found live, not by reasoning: St. Andrews had 900 invoices overdue past its
// 7-day grace, 500 already marked and 400 not, and the sweep applied 0 in 633ms
// without a single warning. That school had silently stopped charging late fees
// for good. After the fix the same run applied 400 in 4.7s, left all 900
// marked, double-charged none, and a second run was a 195ms no-op.
//
// Two things had to change with it, or fixing the filter would have made
// matters worse:
//   - the sweep now does real work, and 400 invoices will not fit inside
//     Prisma's 5s interactive-transaction cap. One transaction per invoice: a
//     late fee is an independent fact, not part of one decision, so a failure
//     on the 400th must not undo the first 399.
//   - the guardian notice moved OUT of the write transaction. A notification
//     commits in its own transaction, so under the old shape a rolled-back run
//     still told every guardian their invoice had grown — nightly, for a charge
//     that never existed.
// =============================================================================

import { Logger } from "@nestjs/common";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { FeeOpsService, LATE_FEE_LINE_PATTERN } from "../../src/fees/fee-ops.service";

type Inv = {
  id: string; totalMinor: number; studentId: string; reference: string;
  createdById: string; currency: string; dueDate: Date; marked: boolean;
};

const seen: { lastArgs?: { orderBy?: unknown; take?: number; cutoffDay?: string }; sql: string[] } = { sql: [] };

/** Enough invoices to make the cap bite: N already marked, then some not. */
function invoices(markedCount: number, unmarkedCount: number): Inv[] {
  const out: Inv[] = [];
  for (let i = 0; i < markedCount + unmarkedCount; i++) {
    out.push({
      id: `inv-${i}`,
      totalMinor: 100_000,
      studentId: `stu-${i}`,
      reference: `INV-${i}`,
      createdById: "staff-1",
      currency: "NGN",
      // The MARKED ones are the oldest, so a query that does not exclude them
      // keeps handing them back ahead of the work that actually remains.
      dueDate: new Date(2026, 0, 1 + i),
      marked: i < markedCount,
    });
  }
  return out;
}

function build(rows: Inv[], opts: { failOn?: string; country?: string; timezone?: string | null } = {}) {
  const events: string[] = [];
  const created: string[] = [];
  const notified: string[] = [];

  const readTx = {
    // The sweep's read is raw SQL now (statuses as literals, so the planner can
    // see them). The fake models what that SQL MEANS, and records what it was
    // ASKED for — order, limit and cutoff — as the Prisma version's args did.
    $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      // Fragments arrive as Prisma.Sql values; flatten text and parameters.
      const parts: string[] = [];
      const params: unknown[] = [];
      const walk = (st: readonly string[], vs: unknown[]) => {
        st.forEach((piece, k) => {
          parts.push(piece);
          if (k < vs.length) {
            const v = vs[k] as { strings?: string[]; values?: unknown[] };
            if (v && Array.isArray(v.strings)) walk(v.strings, v.values ?? []);
            else { params.push(v); parts.push("?"); }
          }
        });
      };
      walk(strings, values);
      const text = parts.join("");
      seen.sql.push(text);
      // The fake honours the filter the SERVICE asks for. If the query does
      // not exclude bills already carrying the marker, they come back and eat
      // the cap — which is exactly the bug.
      const excludesMarked = /NOT EXISTS[\s\S]*description LIKE/.test(text);
      const cutoffDay = params.find((v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) as string | undefined;
      const rs = rows.filter((r) => !excludesMarked || !r.marked);
      if (/count\(\*\)/i.test(text)) return Promise.resolve([{ n: rs.length }]);
      events.push("query");
      const take = params.filter((v) => typeof v === "number").pop() as number | undefined;
      seen.lastArgs = { orderBy: /ORDER BY i\."dueDate", i\.id/.test(text) ? { dueDate: "asc" } : undefined, take, cutoffDay };
      const sorted = [...rs].sort((a, b) => a.dueDate.getTime() - b.dueDate.getTime());
      return Promise.resolve(sorted.slice(0, take ?? sorted.length));
    },
    parentChild: { findMany: () => Promise.resolve([{ parentId: "parent-1" }]) },
  };

  const db = {
    runAsTenantReadOnly: (_c: unknown, fn: (tx: unknown) => Promise<unknown>) => fn(readTx),
    runAsTenant: async (_c: unknown, fn: (tx: unknown) => Promise<unknown>) => {
      events.push("tx:start");
      const tx = {
        invoiceLineItem: {
          findFirst: ({ where }: { where: { invoiceId: string } }) =>
            Promise.resolve(rows.find((r) => r.id === where.invoiceId)?.marked ? { id: "m" } : null),
          create: ({ data }: { data: { invoiceId: string } }) => {
            if (opts.failOn === data.invoiceId) throw new Error("boom");
            created.push(data.invoiceId);
            // The marker IS the idempotency guard, so the fake has to write it
            // — a stub that forgets makes a second run look like a double
            // charge that the real database would never allow.
            const row = rows.find((r) => r.id === data.invoiceId);
            if (row) row.marked = true;
            return Promise.resolve({});
          },
        },
        invoice: { update: () => Promise.resolve({}) },
      };
      try {
        const r = await fn(tx);
        events.push("tx:end");
        return r;
      } catch (e) {
        events.push("tx:rollback");
        throw e;
      }
    },
  };

  const svc = new FeeOpsService(
    db as never,
    { record: jest.fn() } as never,
    {
      enqueue: (_c: unknown, n: { data?: { invoiceId?: string } }) => {
        events.push("notify");
        notified.push(String(n.data?.invoiceId));
        return Promise.resolve({});
      },
    } as never,
    {
      client: {
        school: {
          findMany: () =>
            Promise.resolve([
              {
                id: "school-1",
                lateFeeFlatMinor: 5_000,
                lateFeeGraceDays: 7,
                country: opts.country ?? "NG",
                timezone: opts.timezone === undefined ? null : opts.timezone,
              },
            ]),
        },
      },
    } as never,
    {} as never,
  );
  return { svc, events, created, notified };
}

describe("a school that has already been swept once", () => {
  beforeEach(() => { jest.spyOn(Logger.prototype, "warn").mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it("still charges the invoices that have NOT been charged", async () => {
    // 500 marked — exactly the cap — and 5 that still need a late fee. Under
    // the old shape the cap was filled by the 500 and these 5 were invisible.
    const { svc, created } = build(invoices(500, 5));
    const r = await svc.lateFeeSweep();
    expect(r.feesApplied).toBe(5);
    expect(created).toEqual(["inv-500", "inv-501", "inv-502", "inv-503", "inv-504"]);
  });

  it("never charges an invoice twice", async () => {
    const { svc, created } = build(invoices(500, 5));
    const first = await svc.lateFeeSweep();
    const second = await svc.lateFeeSweep();
    expect(first.feesApplied).toBe(5);
    // The live run behaved exactly this way: 400 applied, then a 195ms no-op.
    expect(second.feesApplied).toBe(0);
    expect(new Set(created).size).toBe(created.length);
  });

  it("asks for the oldest overdue invoices first", async () => {
    const { svc } = build(invoices(0, 3));
    await svc.lateFeeSweep();
    expect(seen.lastArgs?.orderBy).toEqual({ dueDate: "asc" });
    expect(seen.lastArgs?.take).toBe(500);
  });
});

describe("the shape of the work", () => {
  beforeEach(() => { jest.spyOn(Logger.prototype, "warn").mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it("commits each invoice on its own, so one failure costs one invoice", async () => {
    const { svc, created } = build(invoices(0, 4), { failOn: "inv-1" });
    const r = await svc.lateFeeSweep();
    expect(r.feesApplied).toBe(3);
    expect(created).toEqual(["inv-0", "inv-2", "inv-3"]);
  });

  it("tells the guardian only AFTER the fee is committed", async () => {
    const { svc, events } = build(invoices(0, 1));
    await svc.lateFeeSweep();
    // Inside the transaction a notice would land before tx:end — and would
    // survive a rollback, because it commits in a transaction of its own.
    expect(events).toEqual(["query", "tx:start", "tx:end", "notify"]);
  });

  it("sends NO notice for an invoice whose fee did not apply", async () => {
    const { svc, notified } = build(invoices(0, 2), { failOn: "inv-0" });
    await svc.lateFeeSweep();
    expect(notified).toEqual(["inv-1"]);
  });

  it("says so when it truncates instead of reporting a quiet night", async () => {
    const warned: string[] = [];
    jest.spyOn(Logger.prototype, "warn").mockImplementation((m: unknown) => { warned.push(String(m)); });
    const { svc } = build(invoices(0, 500));
    await svc.lateFeeSweep();
    expect(warned.join(" ")).toMatch(/hit its 500-invoice cap/);
  });
});

// -----------------------------------------------------------------------------
// Grace is counted in the SCHOOL's days
// -----------------------------------------------------------------------------
// The cutoff subtracted the grace period from the instant the sweep happened to
// run, which quietly tied the outcome to the cron HOUR. At the default 05:20 UTC
// no catalogued school is affected — every one of them is UTC+0..+8, or Toronto
// and New York at UTC-4, all still on the same calendar day at that hour. Move
// FEE_LATE_FEE_CRON to 02:00 and a Toronto school's parents are charged a day
// into a grace period that has not run out.
//
// The installment OVERDUE state next door already measures from the school's own
// day, with a comment about a parent in Toronto seeing OVERDUE on the due date.
// This is that same rule applied to the path that actually takes money.
// -----------------------------------------------------------------------------

describe("when the grace period runs out", () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /** The cutoff the sweep asked the database for. */
  async function cutoffFor(opts: { at: string; timezone: string | null; country?: string }) {
    jest.setSystemTime(new Date(opts.at));
    const { svc } = build(invoices(0, 0), { timezone: opts.timezone, country: opts.country });
    await svc.lateFeeSweep();
    return new Date(`${seen.lastArgs?.cutoffDay}T00:00:00.000Z`);
  }

  it("measures from the school's calendar day, not the moment of the run", async () => {
    // 02:00 UTC on 20 August. In Toronto (UTC-4) it is still the 19th.
    const toronto = await cutoffFor({ at: "2026-08-20T02:00:00.000Z", timezone: "America/Toronto" });
    const lagos = await cutoffFor({ at: "2026-08-20T02:00:00.000Z", timezone: "Africa/Lagos" });
    // Seven days before each school's own today: the 12th for Toronto, the 13th
    // for Lagos. Both are UTC-midnight, like every @db.Date in this schema.
    expect(toronto.toISOString()).toBe("2026-08-12T00:00:00.000Z");
    expect(lagos.toISOString()).toBe("2026-08-13T00:00:00.000Z");
  });

  it("does not move when the sweep runs at a different hour", async () => {
    // The property the old code lacked: same school day in, same cutoff out.
    const early = await cutoffFor({ at: "2026-08-20T02:00:00.000Z", timezone: "Africa/Lagos" });
    const late = await cutoffFor({ at: "2026-08-20T21:30:00.000Z", timezone: "Africa/Lagos" });
    expect(early.toISOString()).toBe(late.toISOString());
  });

  it("treats a school with no region as the platform's home country", async () => {
    // A null timezone means the platform's home country everywhere else in the
    // codebase, not "unknown" — schools that predate the region model must keep
    // behaving exactly as they did.
    const nullRegion = await cutoffFor({ at: "2026-08-20T02:00:00.000Z", timezone: null });
    const lagos = await cutoffFor({ at: "2026-08-20T02:00:00.000Z", timezone: "Africa/Lagos" });
    expect(nullRegion.toISOString()).toBe(lagos.toISOString());
  });
});

// =============================================================================
// The index is only used if the query PROVES its predicate
// =============================================================================
// `invoice_line_item_late_fee_idx` is partial on `description LIKE 'Late payment
// fee%'`. Postgres uses it only when the query implies that predicate, and a
// bound parameter implies nothing — sent as `LIKE $1` the backlog count hashed
// every line item the school ever billed: 445 ms per capped school per night at
// ten years, 15 ms with the index. Nothing else fails if the two part: the
// sweep stays CORRECT and silently goes back to slow.
describe("the marker test and its index agree", () => {
  const MIGRATIONS = join(__dirname, "../../../../packages/db/prisma/migrations");
  const predicate = () => {
    const dir = readdirSync(MIGRATIONS).find((d) => d.endsWith("_late_fee_marker_index"));
    expect(dir).toBeDefined();
    const sql = readFileSync(join(MIGRATIONS, dir!, "migration.sql"), "utf8").replace(/--.*$/gm, "");
    return /WHERE\s+description\s+LIKE\s+'([^']*)'/.exec(sql)?.[1];
  };

  it("the migration's predicate is the sweep's pattern", () => {
    expect(predicate()).toBe(LATE_FEE_LINE_PATTERN);
  });

  it("the sweep sends that pattern as a LITERAL, in the page AND the backlog count", async () => {
    seen.sql = [];
    const { svc } = build(invoices(0, 600));
    await svc.lateFeeSweep();
    const literal = `l.description LIKE '${LATE_FEE_LINE_PATTERN}'`;
    const page = seen.sql.find((t) => /ORDER BY/.test(t));
    const count = seen.sql.find((t) => /count\(\*\)/i.test(t));
    expect(page).toContain(literal);
    // 600 unmarked against a cap of 500: the count runs, and must say the same.
    expect(count).toContain(literal);
  });
});
