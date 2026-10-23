/**
 * A download revoked before it began.
 *
 * Thirteen components saved fetched files with their own five lines, each
 * ending `a.click(); URL.revokeObjectURL(url);` on a DETACHED link. Chrome
 * forgives it; Firefox and Safari read the blob after the click handler
 * returns, by which time the URL is gone, and the download is cancelled or
 * saved empty with nothing on the page saying so. `lib/save-blob.ts` is the one
 * way to save a fetched file now: attached link, revoked a minute later.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".next" || name === "__tests__") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(tsx?|mjs)$/.test(name)) out.push(full);
  }
  return out;
}

describe("every in-memory download goes through saveBlob", () => {
  const files = ["app", "components", "lib"].flatMap((d) => walk(path.join(ROOT, d)));

  it("scanned the web app", () => {
    expect(files.length).toBeGreaterThan(200);
  });

  it("no file but lib/save-blob.ts makes an object URL", () => {
    const offenders = files
      .filter((f) => !f.endsWith(path.join("lib", "save-blob.ts")))
      .filter((f) => /URL\.createObjectURL\(/.test(readFileSync(f, "utf8")))
      .map((f) => path.relative(ROOT, f));
    expect(offenders).toEqual([]);
  });

  it("saveBlob attaches the link and revokes only after the browser has the bytes", () => {
    const src = readFileSync(path.join(ROOT, "lib/save-blob.ts"), "utf8");
    expect(src).toMatch(/document\.body\.appendChild\(a\)/);
    expect(src).toMatch(/setTimeout\(\(\) => URL\.revokeObjectURL\(url\), REVOKE_AFTER_MS\)/);
    expect(src).not.toMatch(/a\.click\(\);\s*URL\.revokeObjectURL/);
  });
});
