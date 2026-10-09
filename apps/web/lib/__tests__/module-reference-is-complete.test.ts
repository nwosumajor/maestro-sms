// =============================================================================
// The Module & API reference is complete, and every route it names is real
// =============================================================================
// /reference maps each module's process flows to the API routes behind them.
// Its route TABLES are generated (REFERENCE_ROUTES, by build:api-doc); its
// GUIDES are written. Written prose drifts, so this checks the guides against
// the generated inventory on every run:
//   - every "METHOD /path" a flow step names is a route the API declares;
//   - every route the API declares falls under some guide's paths;
//   - every plan module (MODULE_CATALOG) has a guide.
// =============================================================================
import { MODULE_CATALOG } from "@sms/types";
import { REFERENCE_ROUTES } from "../reference/reference-data";
import { MODULE_GUIDES, ownerOf, routesOf } from "../reference/module-guides";

const declared = new Set(REFERENCE_ROUTES.map((r) => `${r.method} ${r.path}`));

describe("the Module & API reference", () => {
  it("read the generated inventory and the guides (an empty set would satisfy everything below)", () => {
    expect(REFERENCE_ROUTES.length).toBeGreaterThan(500);
    expect(MODULE_GUIDES.length).toBeGreaterThan(0);
  });

  it("names only routes the API declares", () => {
    const unknown: string[] = [];
    for (const g of MODULE_GUIDES)
      for (const f of g.flows)
        for (const s of f.steps)
          for (const r of s.routes) if (!declared.has(r)) unknown.push(`${g.key} › ${f.title}: ${r}`);
    expect(unknown).toEqual([]);
  });

  it("keys are unique", () => {
    const keys = MODULE_GUIDES.map((g) => g.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("puts every route the API declares under some guide", () => {
    const orphans = REFERENCE_ROUTES.filter((r) => ownerOf(r.path) === null).map((r) => `${r.method} ${r.path}`);
    expect(orphans).toEqual([]);
  });

  it("lists each route in exactly one guide's table, and every guide's table has routes", () => {
    const listed = MODULE_GUIDES.map((g) => routesOf(g, REFERENCE_ROUTES).length);
    expect(listed.reduce((a, b) => a + b, 0)).toBe(REFERENCE_ROUTES.length);
    expect(MODULE_GUIDES.filter((_, i) => listed[i] === 0).map((g) => g.key)).toEqual([]);
  });

  it("gives a route to the most specific guide", () => {
    expect(ownerOf("/classes/:classId/attendance")?.key).toBe("attendance");
    expect(ownerOf("/classes/:classId")?.key).toBe("lms");
    expect(ownerOf("/students")?.key).toBe("lms");
    expect(ownerOf("/students/:studentId/profile")?.key).toBe("sis");
  });

  it("gives every plan module a guide", () => {
    const covered = new Set(MODULE_GUIDES.flatMap((g) => g.modules));
    expect(MODULE_CATALOG.map((m) => m.key).filter((k) => !covered.has(k))).toEqual([]);
  });

  it("names a module only if it is a real plan module", () => {
    const real = new Set(MODULE_CATALOG.map((m) => m.key as string));
    expect(MODULE_GUIDES.flatMap((g) => g.modules).filter((m) => !real.has(m))).toEqual([]);
  });

  it("every guide has at least one flow, and every step names at least one route", () => {
    const thin = MODULE_GUIDES.flatMap((g) =>
      g.flows.length === 0 ? [`${g.key}: no flows`] : g.flows.flatMap((f) => f.steps.filter((s) => s.routes.length === 0).map((s) => `${g.key} › ${f.title}: ${s.text.slice(0, 40)}`)),
    );
    expect(thin).toEqual([]);
  });
});
