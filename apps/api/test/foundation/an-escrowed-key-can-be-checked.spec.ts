// An escrowed key nobody can CHECK is a hope, not a backup. The script an
// operator runs against the escrowed copy must print exactly what the
// application stores — so this DRIVES the script and compares with the
// application's own function, for a key it could not have been written around.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { keyFingerprint } from "../../src/foundation/field-crypto";

const SCRIPT = join(__dirname, "../../../../infrastructure/scripts/key-fingerprint.mjs");
const run = (stdin: string, args: string[] = []) => spawnSync("node", [SCRIPT, ...args], { input: stdin, encoding: "utf8" });

describe("infrastructure/scripts/key-fingerprint.mjs", () => {
  afterAll(() => { delete process.env.DATA_ENCRYPTION_KEY; });

  it("prints the fingerprint the application computes, for the same key", () => {
    for (const fill of [31, 77, 200]) {
      const key = Buffer.alloc(32, fill).toString("base64");
      process.env.DATA_ENCRYPTION_KEY = key;
      const out = run(key + "\n");
      expect(out.status).toBe(0);
      expect(out.stdout.trim()).toBe(keyFingerprint());
    }
  });

  it("never echoes the key", () => {
    const key = Buffer.alloc(32, 91).toString("base64");
    const out = run(key);
    expect(out.stdout + out.stderr).not.toContain(key);
  });

  it("refuses a key given as an ARGUMENT, and a truncated one", () => {
    const key = Buffer.alloc(32, 91).toString("base64");
    expect(run("", [key]).status).toBe(2);
    const short = run("c2hvcnQ=");
    expect(short.status).toBe(1);
    expect(short.stderr).toContain("32 are needed");
  });
});
