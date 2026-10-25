// =============================================================================
// @RunsPrivileged — work that needs the RLS-bypassing credential runs where
// that credential is, and nowhere else
// =============================================================================
// The internet-facing API does not hold the privileged database credential
// (Golden Rule #4: a compromise of the process that parses the internet must
// not hand over every tenant's data). The credential lives on the WORKER — the
// same image, no HTTP listener, private subnet — which also runs every
// scheduled sweep.
//
// A method that needs it is marked `@RunsPrivileged()`:
//   * in a process that HOLDS the credential (the worker, a single-process dev
//     run, a test that injects a privileged stub) it runs exactly as written;
//   * in a process that does NOT (the API), the call is sent to the worker by
//     NAME over a Redis queue, with its arguments, and the API waits for the
//     answer — the method's own return value, or its own error with its own
//     status.
// Only a MARKED method can be invoked that way: the worker refuses any other
// name. So a compromised API can ask for the operations that exist, with the
// arguments they validate — it cannot run SQL with the credential.
//
// The gate `every-privileged-path-runs-on-the-worker` computes, from source,
// every method that touches the privileged client and fails on one that is not
// marked (or is not reachable only from the worker).
// =============================================================================

import { envOrNull } from "../env";

export interface PrivilegedOpOptions {
  /** How long the API waits for the worker's answer. Sweeps run long. */
  timeoutMs?: number;
}

/** A method the worker may run on the API's behalf. */
export interface PrivilegedOp {
  name: string;
  /** The class that owns it — resolved from the worker's own container. */
  target: abstract new (...args: never[]) => unknown;
  /** The method as written (unwrapped), so the worker runs it, never forwards it. */
  method: (...args: unknown[]) => unknown;
  timeoutMs: number;
}

export const DEFAULT_PRIVILEGED_OP_TIMEOUT_MS = 30_000;

const registry = new Map<string, PrivilegedOp>();

type Forwarder = (op: PrivilegedOp, args: unknown[]) => Promise<unknown>;
let forwarder: Forwarder | null = null;

/**
 * Does THIS process hold the privileged credential? Read from the environment,
 * the same way `PrivilegedDatabaseService` decides whether to open the client,
 * so the two can never disagree.
 */
export function holdsPrivilegedCredential(): boolean {
  return !!(envOrNull("DATABASE_MIGRATE_URL") ?? envOrNull("DATABASE_RETENTION_URL"));
}

/** Installed by the API's privileged-ops client. Null: run inline. */
export function setPrivilegedForwarder(f: Forwarder | null): void {
  forwarder = f;
}

export function privilegedOp(name: string): PrivilegedOp | undefined {
  return registry.get(name);
}

export function privilegedOpNames(): string[] {
  return [...registry.keys()].sort();
}

export function RunsPrivileged(opts: PrivilegedOpOptions = {}): MethodDecorator {
  return (target, propertyKey, descriptor) => {
    const original = descriptor.value as unknown as (...args: unknown[]) => unknown;
    if (typeof original !== "function") throw new Error(`@RunsPrivileged on a non-method: ${String(propertyKey)}`);
    const owner = (target as { constructor: PrivilegedOp["target"] }).constructor;
    const name = `${owner.name}.${String(propertyKey)}`;
    if (registry.has(name)) throw new Error(`Two privileged operations named ${name}`);
    const op: PrivilegedOp = { name, target: owner, method: original, timeoutMs: opts.timeoutMs ?? DEFAULT_PRIVILEGED_OP_TIMEOUT_MS };
    registry.set(name, op);
    const wrapped = function (this: unknown, ...args: unknown[]) {
      // Where the credential is, the work is done here. Where it is not and a
      // worker is reachable, the worker does it. With neither (a unit test, a
      // misconfigured process) the method runs and meets its own null-client
      // handling — exactly as it did before this existed.
      if (holdsPrivilegedCredential() || !forwarder) return original.apply(this, args);
      return forwarder(op, args);
    };
    Object.defineProperty(wrapped, "name", { value: String(propertyKey) });
    descriptor.value = wrapped as unknown as typeof descriptor.value;
    return descriptor;
  };
}
