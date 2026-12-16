/** Jest config for the API (unit specs + the RLS e2e suite under test/). */

/**
 * Suites that act on the WHOLE FLEET — every school in the database, not just
 * the ones they seeded. Run beside other suites, they collide both ways: the
 * finance rollup wrote rows for schools another suite was mid-way through
 * creating (its count moved 4 -> 6) and then blocked that suite deleting them
 * (`platform_finance_month_schoolId_fkey`). Every tenant FK is RESTRICT by
 * design, so the fix is not the schema: these run ALONE, after the rest.
 *   JEST_PHASE=rest   everything EXCEPT these (parallel)
 *   JEST_PHASE=fleet  ONLY these (the script adds --runInBand)
 *   unset             everything, as before (test:db is already --runInBand)
 */
const FLEET_SUITES = ["test/operator/platform-finance\\.e2e-spec\\.ts$"];
const phase = process.env.JEST_PHASE;

const base = {
  preset: "ts-jest",
  testEnvironment: "node",
  rootDir: ".",
  roots: ["<rootDir>/src", "<rootDir>/test"],
  testRegex: ".*\\.(spec|e2e-spec)\\.ts$",
  moduleNameMapper: {
    "^@sms/types/(.*)$": "<rootDir>/../../packages/types/src/$1",
    "^@sms/types$": "<rootDir>/../../packages/types/src/index.ts",
    "^@sms/game-engine$": "<rootDir>/../../packages/game-engine/src/index.ts",
  },
  transform: {
    // The app tsconfig is `module: nodenext` (modern resolution, matches the
    // build). Jest runs on CommonJS, so tests compile through tsconfig.spec.json
    // — it EXTENDS tsconfig.json (inheriting strict, decorators, emitDecorator-
    // Metadata, types, etc.) and only flips module/moduleResolution back to a
    // CommonJS-compatible pair so ts-jest emits requireable CJS.
    "^.+\\.ts$": ["ts-jest", { tsconfig: "<rootDir>/tsconfig.spec.json" }],
  },
};

module.exports = {
  ...base,
  ...(phase === "rest" ? { testPathIgnorePatterns: ["/node_modules/", ...FLEET_SUITES] } : {}),
  ...(phase === "fleet" ? { testRegex: FLEET_SUITES } : {}),
};
