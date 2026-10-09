/**
 * API.md must document EVERY route this API declares.
 *
 * It used to claim it was "generated from the NestJS controllers" and was not:
 * it listed 351 of 901 routes under a headline claiming 634. A reference that
 * is a subset of the surface is worse than no reference at all, because a
 * missing route reads as a route that does not exist — which is exactly the
 * question somebody consults it to answer.
 *
 * It IS generated now (`pnpm --filter @sms/api build:api-doc`), and this is
 * what stops it drifting again: add a route without regenerating and the build
 * fails, naming the route and the command.
 *
 * The gate deliberately does NOT re-run the generator — a test that regenerates
 * the artifact it is checking always passes. It compares the committed file
 * against the shared route extractor, which is the same thing the generator
 * reads.
 */
import fs from "node:fs";
import path from "node:path";
import { apiRoutes } from "../support/api-routes";

const API_MD = path.resolve(__dirname, "..", "..", "..", "..", "API.md");
const REGENERATE = "pnpm --filter @sms/api build:api-doc";

/** Every `METHOD path` the committed reference lists, expanding `GET · PUT` rows. */
function documentedRoutes(markdown: string): Set<string> {
  const found = new Set<string>();
  for (const line of markdown.split("\n")) {
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    if (cells.length < 4) continue;
    const methods = cells[0]
      .split("·")
      .map((m) => m.trim())
      .filter((m) => /^(GET|POST|PUT|PATCH|DELETE)$/.test(m));
    if (methods.length === 0) continue;
    const pathCell = cells[1].match(/^`([^`]+)`$/);
    if (!pathCell) continue;
    for (const m of methods) found.add(`${m} ${pathCell[1]}`);
  }
  return found;
}

describe("API.md is current", () => {
  const markdown = fs.readFileSync(API_MD, "utf8");
  const routes = apiRoutes();
  const documented = documentedRoutes(markdown);

  it("finds a believable number of routes on both sides", () => {
    // A walk that reads nothing produces no offenders and passes silently —
    // the failure `a-gate-must-not-pass-by-finding-nothing` exists to forbid.
    expect(routes.length).toBeGreaterThan(500);
    expect(documented.size).toBeGreaterThan(500);
  });

  it("documents every route the API declares", () => {
    const missing = routes
      .map((r) => `${r.method} ${r.path}`)
      .filter((key) => !documented.has(key))
      .sort();
    expect(
      missing.length === 0
        ? []
        : [`${missing.length} route(s) missing from API.md — run \`${REGENERATE}\``, ...missing.slice(0, 25)],
    ).toEqual([]);
  });

  it("lists no route the API no longer declares", () => {
    // The other direction matters just as much: a reference naming an endpoint
    // that was removed sends a reader to build against something that 404s.
    const live = new Set(routes.map((r) => `${r.method} ${r.path}`));
    const stale = [...documented].filter((key) => !live.has(key)).sort();
    expect(
      stale.length === 0
        ? []
        : [`${stale.length} route(s) in API.md no longer exist — run \`${REGENERATE}\``, ...stale.slice(0, 25)],
    ).toEqual([]);
  });

  it("states the real route and controller counts in its headline", () => {
    // A count typed into prose rots the moment a route is added. The generator
    // writes it; this asserts the committed copy still agrees.
    const controllers = new Set(routes.map((r) => r.file)).size;
    const headline = markdown.match(/\*\*(\d+) routes across (\d+) controllers\.\*\*/);
    expect(headline).not.toBeNull();
    expect({ routes: Number(headline?.[1]), controllers: Number(headline?.[2]) }).toEqual({
      routes: routes.length,
      controllers,
    });
  });

  it("says how to regenerate itself, so a reader does not hand-edit it", () => {
    expect(markdown).toContain(REGENERATE);
    expect(markdown).toMatch(/GENERATED/);
  });
});

/**
 * The web's Module & API reference (/reference) is built from a SECOND
 * generated file, `apps/web/lib/reference/reference-data.ts`, written by the
 * same command. Regenerating API.md and committing only that would leave the
 * reference page a version behind — so the same two directions are asserted of
 * it, plus the two flags a reader acts on (password re-confirmation, public).
 */
describe("the web reference's route data is current", () => {
  const REFERENCE = path.resolve(__dirname, "..", "..", "..", "web", "lib", "reference", "reference-data.ts");
  const src = fs.readFileSync(REFERENCE, "utf8");
  const json = src.slice(src.indexOf("= [") + 2, src.lastIndexOf("]") + 1);
  const rows = JSON.parse(json) as Array<{ method: string; path: string; stepUp: boolean; isPublic: boolean }>;
  const routes = apiRoutes();

  it("read a believable number of rows", () => {
    expect(rows.length).toBeGreaterThan(500);
  });

  it("lists exactly the routes the API declares, with the same flags", () => {
    const want = routes.map((r) => `${r.method} ${r.path} stepUp=${r.stepUp} public=${r.isPublic}`).sort();
    const have = rows.map((r) => `${r.method} ${r.path} stepUp=${r.stepUp} public=${r.isPublic}`).sort();
    const missing = want.filter((k) => !have.includes(k));
    const stale = have.filter((k) => !want.includes(k));
    expect(
      missing.length + stale.length === 0
        ? []
        : [`reference-data.ts is stale — run \`${REGENERATE}\``, ...missing.slice(0, 15).map((k) => `missing: ${k}`), ...stale.slice(0, 15).map((k) => `stale: ${k}`)],
    ).toEqual([]);
  });

  it("is marked as generated", () => {
    expect(src).toContain(REGENERATE);
  });
});
