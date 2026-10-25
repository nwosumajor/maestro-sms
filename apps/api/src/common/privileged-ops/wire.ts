// =============================================================================
// What crosses between the API and the privileged worker — and how
// =============================================================================
// A privileged operation's arguments go to the worker and its answer comes
// back over Redis, so everything is JSON. Three things JSON loses would change
// behaviour on the way, and each is carried explicitly:
//   * a Date (JSON makes it a string, and code that called `.getTime()` on the
//     answer would throw — or worse, compare strings);
//   * an HttpException (its STATUS is the whole point: a 404 must stay a 404,
//     never become a 500);
//   * a Prisma known-request error (its CODE is what the global filters map —
//     P2002 to 409, P2003 to 400).
// Anything else that throws arrives as a plain Error carrying its message.
// =============================================================================

import { HttpException } from "@nestjs/common";
import { Prisma } from "@sms/db";

const DATE = "$date";
const BUF = "$buffer";

/** JSON text for a value, with Dates tagged so they come back as Dates. */
export function encode(value: unknown): string {
  return JSON.stringify(value, function (this: Record<string, unknown>, key: string, v: unknown) {
    // `this[key]` is the value BEFORE Date#toJSON ran — the only place a Date is still a Date.
    const raw = this[key];
    if (raw instanceof Date) return { [DATE]: Number.isNaN(raw.getTime()) ? null : raw.toISOString() };
    if (typeof raw === "bigint") return raw.toString();
    // A file (a generated PDF) crosses as base64 and comes back a Buffer.
    if (Buffer.isBuffer(raw)) return { [BUF]: raw.toString("base64") };
    // A function cannot cross a process boundary, and JSON would DROP it in
    // silence — the worker would run with an argument missing. Loud instead.
    if (typeof raw === "function") throw new TypeError(`cannot send a function (${key || "value"}) to the privileged worker`);
    return v;
  }) ?? "null";
}

export function decode<T = unknown>(text: string): T {
  return JSON.parse(text, (_key, v: unknown) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      const keys = Object.keys(o);
      if (keys.length === 1 && keys[0] === DATE) return o[DATE] === null ? new Date(NaN) : new Date(o[DATE] as string);
      if (keys.length === 1 && keys[0] === BUF) return Buffer.from(o[BUF] as string, "base64");
    }
    return v;
  }) as T;
}

export type WireError =
  | { kind: "http"; status: number; response: unknown }
  | { kind: "prisma"; code: string; message: string; meta?: unknown }
  | { kind: "error"; name: string; message: string };

export function errorToWire(err: unknown): WireError {
  if (err instanceof HttpException) return { kind: "http", status: err.getStatus(), response: err.getResponse() };
  if (err instanceof Prisma.PrismaClientKnownRequestError) return { kind: "prisma", code: err.code, message: err.message, meta: err.meta };
  const e = err as Error;
  return { kind: "error", name: e?.name ?? "Error", message: String(e?.message ?? err) };
}

export function wireToError(w: WireError): Error {
  if (w.kind === "http") return new HttpException(w.response as string | Record<string, unknown>, w.status);
  if (w.kind === "prisma") {
    return new Prisma.PrismaClientKnownRequestError(w.message, { code: w.code, clientVersion: Prisma.prismaVersion.client, meta: w.meta as Record<string, unknown> });
  }
  const e = new Error(w.message);
  e.name = w.name;
  return e;
}
