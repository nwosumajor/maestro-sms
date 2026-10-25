/**
 * The API ↔ worker contract for privileged operations, driven end to end
 * except for Redis itself: the API side encodes a call, the worker side runs
 * it (`runPrivilegedOp`, the processor's body) and answers, the API side
 * decodes the answer — so what a forwarded method returns or throws is exactly
 * what it would have returned or thrown in-process.
 */
import { HttpException, NotFoundException } from "@nestjs/common";
import { Prisma } from "@sms/db";
import { currentImpersonator } from "../../src/auth/request-context";
import { requestContext } from "../../src/auth/request-context";
import { decode, encode, errorToWire, wireToError } from "../../src/common/privileged-ops/wire";
import { RunsPrivileged, setPrivilegedForwarder, privilegedOp } from "../../src/common/privileged-ops/runs-privileged";
import { runPrivilegedOp } from "../../src/common/privileged-ops/privileged-ops.module";

class Ledger {
  calls: unknown[][] = [];
  @RunsPrivileged()
  async when(at: Date, n: number): Promise<{ at: Date; doubled: number; seenBy?: string }> {
    this.calls.push([at, n]);
    return { at, doubled: n * 2, seenBy: currentImpersonator() };
  }
  @RunsPrivileged()
  async missing(id: string): Promise<never> {
    throw new NotFoundException(`No such thing as ${id}`);
  }
  @RunsPrivileged()
  async conflict(): Promise<never> {
    throw new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: Prisma.prismaVersion.client });
  }
  @RunsPrivileged()
  async pdf(): Promise<{ buffer: Buffer; filename: string }> {
    return { buffer: Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 255]), filename: "paper.pdf" };
  }
  /** Not marked: must never be callable by name. */
  async notAnOperation(): Promise<string> {
    return "should not run";
  }
}

const workerInstance = new Ledger();
const moduleRef = { get: () => workerInstance } as never;

/** The API side, minus Redis: encode → worker → decode, as PrivilegedOpsClient.call does. */
function wireForwarder() {
  setPrivilegedForwarder(async (op, args) => {
    const text = await runPrivilegedOp(moduleRef, { op: op.name, args: encode(args), ctx: { impersonatedBy: currentImpersonator() } });
    const answer = decode<{ ok: true; value: unknown } | { ok: false; error: never }>(text);
    if (!answer.ok) throw wireToError(answer.error);
    return answer.value;
  });
}

const saved = { m: process.env.DATABASE_MIGRATE_URL, r: process.env.DATABASE_RETENTION_URL };
beforeEach(() => {
  // The API: NO privileged credential.
  delete process.env.DATABASE_MIGRATE_URL;
  delete process.env.DATABASE_RETENTION_URL;
  workerInstance.calls = [];
  wireForwarder();
});
afterAll(() => {
  setPrivilegedForwarder(null);
  if (saved.m !== undefined) process.env.DATABASE_MIGRATE_URL = saved.m;
  if (saved.r !== undefined) process.env.DATABASE_RETENTION_URL = saved.r;
});

describe("a forwarded privileged call", () => {
  it("runs on the WORKER's instance, not the caller's, and returns Dates as Dates", async () => {
    const api = new Ledger();
    const at = new Date("2026-10-23T10:00:00.000Z");
    const out = await api.when(at, 21);
    expect(api.calls).toEqual([]); // nothing ran in the API
    expect(workerInstance.calls).toHaveLength(1);
    expect(out.doubled).toBe(42);
    expect(out.at).toBeInstanceOf(Date);
    expect(out.at.toISOString()).toBe(at.toISOString());
    expect(workerInstance.calls[0][0]).toBeInstanceOf(Date);
  });

  it("carries who is impersonating whom, so the worker's audit rows still say so", async () => {
    const out = await requestContext.run({ impersonatedBy: "owner-1" }, () => new Ledger().when(new Date(), 1));
    expect(out.seenBy).toBe("owner-1");
  });

  it("keeps an HTTP error's STATUS and message — a 404 stays a 404", async () => {
    const err = await new Ledger().missing("x-1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(404);
    expect((err as HttpException).message).toBe("No such thing as x-1");
  });

  it("keeps a Prisma error's CODE, so the global filter still answers 409", async () => {
    const err = await new Ledger().conflict().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect((err as Prisma.PrismaClientKnownRequestError).code).toBe("P2002");
  });

  it("returns a file as a Buffer, byte for byte", async () => {
    const out = await new Ledger().pdf();
    expect(Buffer.isBuffer(out.buffer)).toBe(true);
    expect([...out.buffer]).toEqual([0x25, 0x50, 0x44, 0x46, 0, 255]);
  });

  it("runs in-process where the credential IS held (the worker, a single-process dev run)", async () => {
    process.env.DATABASE_MIGRATE_URL = "postgresql://worker/held";
    const here = new Ledger();
    await here.when(new Date(), 2);
    expect(here.calls).toHaveLength(1);
    expect(workerInstance.calls).toHaveLength(0);
  });
});

describe("the worker refuses what is not an operation", () => {
  it("refuses a name nobody marked — never resolves it some other way", async () => {
    const text = await runPrivilegedOp(moduleRef, { op: "Ledger.notAnOperation", args: encode([]), ctx: {} });
    const answer = decode<{ ok: boolean; error: { kind: string; status: number } }>(text);
    expect(answer.ok).toBe(false);
    expect(answer.error).toMatchObject({ kind: "http", status: 503 });
    expect(privilegedOp("Ledger.notAnOperation")).toBeUndefined();
    expect(privilegedOp("Ledger.when")).toBeDefined();
  });

  it("refuses arguments that are not an argument list", async () => {
    const text = await runPrivilegedOp(moduleRef, { op: "Ledger.when", args: encode({ not: "an array" }), ctx: {} });
    expect(decode<{ ok: boolean }>(text).ok).toBe(false);
    expect(workerInstance.calls).toEqual([]);
  });
});

describe("the wire", () => {
  it("refuses to send a function rather than dropping it in silence", () => {
    expect(() => encode([() => 1])).toThrow(/cannot send a function/);
  });
  it("round-trips nested Dates and an invalid Date", () => {
    const v = decode<{ a: { b: Date[] }; bad: Date }>(encode({ a: { b: [new Date(0)] }, bad: new Date(NaN) }));
    expect(v.a.b[0].getTime()).toBe(0);
    expect(Number.isNaN(v.bad.getTime())).toBe(true);
  });
  it("turns an unknown error into a plain Error carrying its message", () => {
    const e = wireToError(errorToWire(new TypeError("boom")));
    expect(e.message).toBe("boom");
    expect(e.name).toBe("TypeError");
  });
});
