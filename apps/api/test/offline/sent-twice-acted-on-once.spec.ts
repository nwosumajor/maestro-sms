// An action saved OFFLINE is sent again whenever the device is unsure it
// arrived — so the server must act on it ONCE. Drives the real interceptor
// with a store that models the unique index (a second claim is P2002).
import { BadRequestException, ConflictException, ForbiddenException, HttpException } from "@nestjs/common";
import { Prisma } from "@sms/db";
import { lastValueFrom, of, throwError } from "rxjs";
import { IdempotencyInterceptor } from "../../src/common/idempotency.interceptor";

type Row = { schoolId: string; userId: string; key: string; route: string; status: string; httpStatus: number | null; response: unknown };

function store() {
  const rows: Row[] = [];
  const find = (userId: string, key: string) => rows.find((r) => r.userId === userId && r.key === key);
  const tx = {
    offlineSubmission: {
      create: async ({ data }: { data: Omit<Row, "httpStatus" | "response"> }) => {
        if (rows.some((r) => r.schoolId === data.schoolId && r.userId === data.userId && r.key === data.key)) {
          throw new Prisma.PrismaClientKnownRequestError("dup", { code: "P2002", clientVersion: "t" });
        }
        rows.push({ httpStatus: null, response: null, ...data });
        return data;
      },
      findFirst: async ({ where }: { where: { userId: string; key: string } }) => find(where.userId, where.key) ?? null,
      updateMany: async ({ where, data }: { where: { userId: string; key: string }; data: Partial<Row> }) => {
        const r = find(where.userId, where.key);
        if (r) Object.assign(r, data);
        return { count: r ? 1 : 0 };
      },
      deleteMany: async ({ where }: { where: { userId: string; key: string; status: string } }) => {
        const i = rows.findIndex((r) => r.userId === where.userId && r.key === where.key && r.status === where.status);
        if (i >= 0) rows.splice(i, 1);
        return { count: i >= 0 ? 1 : 0 };
      },
    },
  };
  const db = { runAsTenant: async (_c: unknown, fn: (t: typeof tx) => unknown) => fn(tx) };
  return { rows, db };
}

function ctx(key: string | undefined, userId = "u1") {
  const res = { statusCode: 201, status(n: number) { this.statusCode = n; return this; } };
  const req = { headers: key ? { "idempotency-key": key } : {}, principal: { schoolId: "s1", userId }, method: "POST", route: { path: "/members/scan/:code" } };
  return { res, c: { switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }) } as never };
}

describe("an action sent twice is acted on once", () => {
  it("without a key, every request runs as it always did", async () => {
    const { db, rows } = store();
    const i = new IdempotencyInterceptor(db as never);
    let runs = 0;
    const h = { handle: () => { runs++; return of({ ok: 1 }); } };
    await lastValueFrom(i.intercept(ctx(undefined).c, h));
    await lastValueFrom(i.intercept(ctx(undefined).c, h));
    expect(runs).toBe(2);
    expect(rows).toHaveLength(0);
  });

  it("refuses a key of the wrong shape rather than trusting it", async () => {
    const { db } = store();
    const i = new IdempotencyInterceptor(db as never);
    await expect(lastValueFrom(i.intercept(ctx("bad key!").c, { handle: () => of(1) }))).rejects.toBeInstanceOf(BadRequestException);
  });

  it("a resend gets the FIRST outcome — same body, same status — and the work does not run again", async () => {
    const { db, rows } = store();
    const i = new IdempotencyInterceptor(db as never);
    let runs = 0;
    const h = { handle: () => { runs++; return of({ recorded: true, n: runs }); } };
    const first = await lastValueFrom(i.intercept(ctx("scan-0001-abcd").c, h));
    const again = ctx("scan-0001-abcd");
    const second = await lastValueFrom(i.intercept(again.c, h));
    expect(runs).toBe(1);
    expect(second).toEqual(first);
    expect(again.res.statusCode).toBe(201);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "DONE", httpStatus: 201 });
  });

  it("a REFUSAL is an outcome too: replayed with its status, not re-decided", async () => {
    const { db } = store();
    const i = new IdempotencyInterceptor(db as never);
    let runs = 0;
    const h = { handle: () => { runs++; return throwError(() => new ForbiddenException("Not your class")); } };
    await expect(lastValueFrom(i.intercept(ctx("reg-0001-abcd").c, h))).rejects.toBeInstanceOf(ForbiddenException);
    const err = await lastValueFrom(i.intercept(ctx("reg-0001-abcd").c, h)).catch((e: unknown) => e);
    expect(runs).toBe(1);
    expect((err as HttpException).getStatus()).toBe(403);
    expect(JSON.stringify((err as HttpException).getResponse())).toContain("Not your class");
  });

  it("a server fault RELEASES the key, so the resend can act", async () => {
    const { db, rows } = store();
    const i = new IdempotencyInterceptor(db as never);
    let runs = 0;
    const h = { handle: () => { runs++; return runs === 1 ? throwError(() => new Error("db busy")) : of({ ok: true }); } };
    await expect(lastValueFrom(i.intercept(ctx("clk-0001-abcd").c, h))).rejects.toThrow("db busy");
    expect(rows).toHaveLength(0);
    await expect(lastValueFrom(i.intercept(ctx("clk-0001-abcd").c, h))).resolves.toEqual({ ok: true });
    expect(runs).toBe(2);
  });

  it("a resend while the first is still running is told to wait, never run beside it", async () => {
    const { db, rows } = store();
    rows.push({ schoolId: "s1", userId: "u1", key: "slow-0001-abcd", route: "x", status: "PENDING", httpStatus: null, response: null });
    const i = new IdempotencyInterceptor(db as never);
    let runs = 0;
    const err = await lastValueFrom(i.intercept(ctx("slow-0001-abcd").c, { handle: () => { runs++; return of(1); } })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    // The ONE 409 a device retries says so — every other 409 is a final answer.
    expect((err as ConflictException).getResponse()).toMatchObject({ code: "IDEMPOTENCY_IN_PROGRESS" });
    expect(runs).toBe(0);
  });

  it("a business 409 (a closed clock-in window) is FINAL — replayed, not re-decided; a 429 lock-out is not", async () => {
    const { db, rows } = store();
    const i = new IdempotencyInterceptor(db as never);
    let runs = 0;
    const closed = { handle: () => { runs++; return throwError(() => new ConflictException("Clock-in is open 07:00–09:00")); } };
    await lastValueFrom(i.intercept(ctx("win-0001-abcd").c, closed)).catch(() => undefined);
    await lastValueFrom(i.intercept(ctx("win-0001-abcd").c, closed)).catch(() => undefined);
    expect(runs).toBe(1);
    expect(rows[0]).toMatchObject({ status: "DONE", httpStatus: 409 });
    const locked = { handle: () => { runs++; return throwError(() => new HttpException("Too many wrong codes", 429)); } };
    await lastValueFrom(i.intercept(ctx("lock-0001-abcd").c, locked)).catch(() => undefined);
    expect(rows.find((r) => r.key === "lock-0001-abcd")).toBeUndefined();
  });

  it("one person's key is never another's: the same key from a different user acts", async () => {
    const { db } = store();
    const i = new IdempotencyInterceptor(db as never);
    let runs = 0;
    const h = { handle: () => { runs++; return of({ n: runs }); } };
    await lastValueFrom(i.intercept(ctx("shared-0001-ab", "u1").c, h));
    await lastValueFrom(i.intercept(ctx("shared-0001-ab", "u2").c, h));
    expect(runs).toBe(2);
  });
});
