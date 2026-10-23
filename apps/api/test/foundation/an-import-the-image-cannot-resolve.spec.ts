// =============================================================================
// An import the production image cannot resolve
// =============================================================================
// The production image installs the API's DECLARED dependencies and nothing
// else. In the workspace, a package that only arrives transitively still
// resolves — so `import { text } from "express"` (express comes in through
// @nestjs/platform-express) passed every test, compiled the whole module graph
// (`the-api-boots`), and then killed the API at boot in the image: "Cannot find
// module 'express'". The live stack answered 500 on every route.
//
// This walks every source file and requires each RUNTIME import to be a Node
// built-in, a workspace package, or a declared production dependency. A
// type-only import is erased at build and needs nothing at runtime.
// =============================================================================

import { builtinModules } from "node:module";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "../..");
const SRC = join(ROOT, "src");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
const declared = new Set(Object.keys(pkg.dependencies ?? {}));
const builtins = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const f = join(dir, e);
    if (statSync(f).isDirectory()) walk(f, out);
    else if (f.endsWith(".ts") && !f.endsWith(".spec.ts")) out.push(f);
  }
  return out;
}

/** `@scope/name/sub` -> `@scope/name`; `name/sub` -> `name`. */
function packageOf(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

describe("every runtime import resolves in the production image", () => {
  const files = walk(SRC);
  const imports: Array<{ file: string; spec: string }> = [];
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    // Static imports and re-exports that are NOT type-only, plus require().
    for (const m of src.matchAll(/^\s*(?:import|export)\s+(?!type\b)(?:[^'";]*?\s+from\s+)?["']([^"']+)["']/gm)) imports.push({ file: f, spec: m[1] });
    for (const m of src.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)) imports.push({ file: f, spec: m[1] });
  }

  it("scanned the source and found its imports", () => {
    expect(files.length).toBeGreaterThan(200);
    expect(imports.length).toBeGreaterThan(1000);
  });

  it("imports at runtime only what the image installs", () => {
    const missing = imports
      .filter(({ spec }) => !spec.startsWith(".") && !builtins.has(spec) && !builtins.has(packageOf(spec)))
      .filter(({ spec }) => !declared.has(packageOf(spec)))
      .map(({ file, spec }) => `${file.slice(SRC.length + 1)}: "${spec}" is not a production dependency of @sms/api — it resolves in the workspace and not in the image`);
    expect([...new Set(missing)]).toEqual([]);
  });
});
