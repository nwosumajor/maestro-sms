/**
 * Every privileged path runs on the WORKER — the internet-facing API does not
 * hold the credential (Golden Rule #4).
 *
 * The set is COMPUTED from source (test/support/privileged-paths.ts): every
 * method that reads the injected PrivilegedDatabaseService, or calls one of its
 * own class's unmarked members that does, followed transitively — and every
 * such member reached from a constructor-registered hook. Each public one must
 * be `@RunsPrivileged()`, so in the API it is sent to the worker by name; left
 * unmarked, it would run in the API against a null client and either refuse
 * ("not configured") or — for the best-effort ones — skip its work in silence.
 *
 * Found by this gate on its first run: the money-control approval hook wrote
 * the school's threshold through the privileged client from INSIDE the
 * approval's transaction, registered in the constructor where no method scan
 * looked.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { API_SRC, privilegedMethods } from "../support/privileged-paths";
import { stripComments } from "../support/strip-comments";

describe("every privileged path runs on the worker", () => {
  const all = privilegedMethods();

  it("found the privileged methods at all — the scan has not silently broken", () => {
    // ~200 today. A walk that finds nothing passes covering nothing.
    expect(all.length).toBeGreaterThan(150);
    expect(all.filter((m) => m.decorated).length).toBeGreaterThan(150);
  });

  it("marks every public method that reaches the privileged client", () => {
    const offenders = all
      .filter((m) => !m.isPrivate && !m.processor && !m.decorated)
      .map((m) => `${m.file}: ${m.className}.${m.method}`);
    expect(offenders).toEqual([]);
  });

  it("marks nothing private — a private method is never called by name from another process", () => {
    // The worker resolves an operation by name on its own instance; a private
    // one would be reachable only because the decorator registered it.
    const offenders = all.filter((m) => m.isPrivate && m.decorated).map((m) => `${m.file}: ${m.className}.${m.method}`);
    expect(offenders).toEqual([]);
  });

  it("imports the decorator BEFORE its first use in every file", () => {
    // TypeScript treats an import anywhere in a file as hoisted; compiled
    // CommonJS does not — the import is a `const … = require()` where it was
    // written, and a class above it that uses the decorator throws "Cannot
    // access before initialization" AT BOOT. The typecheck and every unit test
    // passed with one like that; the API and the worker both failed to start.
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d)) {
        const p = join(d, e);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith(".ts")) files.push(p);
      }
    };
    walk(API_SRC);
    const offenders: string[] = [];
    let scanned = 0;
    for (const f of files) {
      // Comments stripped: a file that only MENTIONS the decorator uses nothing.
      const src = stripComments(readFileSync(f, "utf8"));
      const use = src.indexOf("@RunsPrivileged(");
      if (use < 0) continue;
      scanned++;
      const imp = src.search(/import \{[^}]*\bRunsPrivileged\b[^}]*\} from/);
      if (imp < 0 || imp > use) offenders.push(f.slice(API_SRC.length + 1));
    }
    expect(scanned).toBeGreaterThan(40);
    expect(offenders).toEqual([]);
  });
});
