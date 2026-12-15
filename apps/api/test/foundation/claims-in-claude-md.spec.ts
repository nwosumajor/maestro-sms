// =============================================================================
// The contract file has to be true
// =============================================================================
// CLAUDE.md is loaded into context every session and is what every decision here
// is taken against. A stale claim in it is not a documentation nit: it is a
// premise, and everything reasoned from it inherits the error.
//
// Checked, and it had rotted:
//
//   "18 school roles"          19 are seeded, 17 of them school-scoped, and the
//                              paragraph had never heard of manager_admin — a
//                              real role added by the platform permission split
//   "all 24 RLS files"         112
//   "71 RLS-enabled tenant     196
//    tables"
//
// The last two sit inside a paragraph headed "FULL-STACK VERIFIED (2026-06-27)",
// which was TRUE on that date. Rewriting a dated record would falsify history, so
// it is marked as a snapshot and points at the gate that keeps coverage honest
// now — `rls.e2e-spec.ts` computes its set from `pg_class` rather than counting
// by hand. The role sentence is present tense, so it is corrected.
//
// This test is the same instrument `pricing-consistency.test.ts` already applies
// to the owner-facing documents: read the file from disk and assert it states
// what the constants say. A number typed into prose rots the moment the code
// moves; a number a test reads cannot.
// =============================================================================

import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROLE_PERMISSIONS } from "@sms/types";

// The contract is the root file PLUS its topic files (.claude/rules/*.md), each
// loaded when work touches the paths in its header. A claim may live in either.
const REPO = join(__dirname, "../../../..");
const ROOT = readFileSync(join(REPO, "CLAUDE.md"), "utf8");
const RULES_DIR = join(REPO, ".claude/rules");
const RULE_FILES = readdirSync(RULES_DIR).filter((f) => f.endsWith(".md")).sort();
const RULES = RULE_FILES.map((f) => ({ file: f, text: readFileSync(join(RULES_DIR, f), "utf8") }));
const DOC = [ROOT, ...RULES.map((r) => r.text)].join("\n");
const ROLES = Object.keys(ROLE_PERMISSIONS);
/** The two that are not scoped to a school. Everything else is a school role. */
const PLATFORM_ROLES = ["super_admin", "manager_admin"];

describe("the RBAC paragraph", () => {
  it("names every role that is actually seeded", () => {
    // manager_admin was missing for months. A reader planning a change around
    // "the roles" would not have known it existed.
    const missing = ROLES.filter((r) => !DOC.includes(r));
    expect(missing).toEqual([]);
  });

  it("states the right total", () => {
    const words: Record<number, string> = { 17: "SEVENTEEN", 18: "EIGHTEEN", 19: "NINETEEN", 20: "TWENTY", 21: "TWENTY-ONE", 22: "TWENTY-TWO" };
    const expected = words[ROLES.length];
    expect([ROLES.length, expected]).not.toEqual([ROLES.length, undefined]);
    expect(DOC).toContain(`${expected} roles in all`);
  });

  it("states the right split between school and platform", () => {
    const school = ROLES.filter((r) => !PLATFORM_ROLES.includes(r)).length;
    expect(DOC).toContain(`${school} school-scoped`);
  });

  it("does not still claim a count that has been superseded", () => {
    // The specific sentence this test was written for.
    expect(DOC).not.toMatch(/— 18 school roles/);
  });
});

describe("the global-tables paragraph", () => {
  it("names every table that genuinely has no row security", () => {
    // "List them; never leave it implicit" was an instruction nothing enforced.
    // rls.e2e-spec.ts gates the set against the database; this checks the prose
    // agrees, so a reader is not told a different story from the gate.
    for (const t of ["_prisma_migrations", "school", "role", "permission", "role_permission", "ultimate_competition", "ultimate_participant"]) {
      expect([t, DOC.includes(t)]).toEqual([t, true]);
    }
  });

  it("does not call a table with restrictive policies 'RLS-exempt'", () => {
    // plan_price and its siblings are global AND have RLS enabled with app-role
    // SELECT-only policies. Calling that "exempt" undersells the posture, and a
    // reader deciding whether a new global table needs policies would take the
    // wrong lesson.
    expect(DOC).toMatch(/"global" is NOT the same as "unprotected"|global. is NOT the same as .unprotected/);
  });
});

describe("the dated verification record", () => {
  it("is marked as a snapshot rather than read as current", () => {
    // Its numbers were true on 2026-06-27 and are not now. Left as history —
    // rewriting a dated record would falsify it — but labelled, so nobody reads
    // "71 tenant tables" as today's coverage.
    const at = DOC.indexOf("FULL-STACK VERIFIED end-to-end (2026-06-27)");
    expect(at).toBeGreaterThan(-1);
    expect(DOC.slice(at, at + 400)).toMatch(/SNAPSHOT OF THAT DATE/);
  });

  it("points at the gate that is authoritative instead", () => {
    // The durable answer to a rotting count is a computed set, not a fresher
    // number: rls.e2e-spec.ts introspects pg_class and fails on an untested
    // tenant table.
    const at = DOC.indexOf("FULL-STACK VERIFIED end-to-end (2026-06-27)");
    expect(DOC.slice(at, at + 700)).toMatch(/rls\.e2e-spec\.ts/);
  });
});

describe("the index of where the detail lives", () => {
  // CLAUDE.md was 12,719 lines, 87% of it write-ups of individual fixes. Those
  // moved to docs/ENGINEERING-LOG.md and the RULES were distilled into it, so a
  // session loads the contract rather than the case law. That trade only holds
  // while the pointer is true: an index naming a file that does not exist is
  // this repo's own recorded defect (a registry note named a screen that had
  // never existed), and it is worse here, because a reader who follows a dead
  // link concludes the reasoning was lost rather than moved.
  const REFERENCED = [
    "docs/ENGINEERING-LOG.md",
    "API.md",
    "docs/RUNBOOK-INCIDENT-RESPONSE.md",
    "docs/RUNBOOK-BACKUP-RESTORE.md",
    "docs/ONBOARDING-MANUAL.html",
    "DEAD_AND_WOUNDED_PLATFORM_SPEC.md",
    "docs/PRODUCTION_DEPLOYMENT.md",
    "docs/SCHOOL_OWNER_PROPOSAL.md",
  ];
  const repoRoot = join(__dirname, "../../../..");

  it("names each document, and each one exists", () => {
    const broken = REFERENCED.filter((f) => !DOC.includes(f) || !existsSync(join(repoRoot, f)));
    expect(broken).toEqual([]);
  });

  it("states the number of write-ups the log actually holds", () => {
    // The count that rots, one more time — and the reason the log is worth
    // opening is that it is complete. A shrinking number would mean entries
    // were dropped in a move rather than relocated.
    const log = readFileSync(join(repoRoot, "docs/ENGINEERING-LOG.md"), "utf8");
    const entries = log.split("\n").filter((l) => l.startsWith("### ")).length;
    expect(entries).toBeGreaterThan(200); // a walk that finds nothing must not pass
    expect(DOC).toContain(`${entries} written-up fixes`);
  });

  it("is a contract file a session can actually hold, not a case history", () => {
    // The reason for the split. 12,719 lines went into context every session;
    // if it grows back the distillation has stopped happening and the rules are
    // being buried in the instances again. The ROOT loads on every task, so it
    // holds only what applies to every task; a module's rules go in its file.
    expect(ROOT.split("\n").length).toBeLessThan(1100);
    for (const r of RULES) expect([r.file, r.text.split("\n").length < 700]).toEqual([r.file, true]);
  });
});

describe("the contract's topic files", () => {
  // Every file git tracks, to test each `paths:` glob against.
  const tracked = execSync("git ls-files", { cwd: REPO, encoding: "utf8" }).split("\n").filter(Boolean);
  const toRegex = (glob: string) =>
    new RegExp(
      "^" +
        glob
          .replace(/[.+^${}()|[\]\\]/g, "\\$&")
          .replace(/\*\*\//g, "\u0000")
          .replace(/\*\*/g, ".*")
          .replace(/\*/g, "[^/]*")
          .replace(/\u0000/g, "(?:.*/)?") +
        "$",
    );
  const pathsOf = (text: string) => {
    const head = /^---\n([\s\S]*?)\n---\n/.exec(text);
    return head ? [...head[1]!.matchAll(/^\s+- "([^"]+)"$/gm)].map((m) => m[1]!) : [];
  };

  it("exist — a walk that finds nothing must not pass", () => {
    expect(RULES.length).toBeGreaterThan(10);
    expect(tracked.length).toBeGreaterThan(1000);
  });

  it("each say WHEN they load, and every glob matches a real file (a rule that can never load is not a rule)", () => {
    const dead: string[] = [];
    for (const r of RULES) {
      const globs = pathsOf(r.text);
      if (globs.length === 0) dead.push(`${r.file}: no paths`);
      for (const g of globs) if (!tracked.some((t) => toRegex(g).test(t))) dead.push(`${r.file}: ${g}`);
    }
    expect(dead).toEqual([]);
  });

  it("each carry rules, not just a header — offline.md once shipped empty when a reflow moved its one line elsewhere", () => {
    const empty = RULES.filter((r) => {
      const body = r.text.replace(/^---\n[\s\S]*?\n---\n/, "").split("\n").filter((l) => l.trim() && !l.startsWith("# ") && !l.startsWith("Part of the project contract"));
      return body.length < 5;
    }).map((r) => r.file);
    expect(empty).toEqual([]);
  });

  it("are each listed in the root's table, so they are found even when not loaded", () => {
    const unlisted = RULE_FILES.filter((f) => !ROOT.includes(`.claude/rules/${f}`));
    expect(unlisted).toEqual([]);
  });
});
