#!/usr/bin/env node
// =============================================================================
// THE DEPENDENCY GATE — no NEW high/critical advisory reaches main.
// =============================================================================
// Most breaches now arrive through a library, not the app's own code, and
// nothing checked ours: a first audit found 7 critical and 29 high. This runs
// `pnpm audit --prod` and FAILS on:
//   - a high/critical advisory not listed in security/accepted-advisories.json;
//   - an accepted entry past its `reviewBy` date (acceptance is a deadline,
//     not a permanent exemption);
//   - an accepted entry whose advisory no longer appears (the fix landed —
//     delete the entry, so the list only ever says what is still true).
// Fails CLOSED if the audit cannot run: a gate that could not look must not
// read as a gate that found nothing.
// =============================================================================
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const accepted = JSON.parse(readFileSync(join(root, "security/accepted-advisories.json"), "utf8")).accepted;
const today = new Date().toISOString().slice(0, 10);

const res = spawnSync("pnpm", ["audit", "--prod", "--json"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
let report;
try {
  report = JSON.parse(res.stdout);
} catch {
  console.error("audit-gate: `pnpm audit` produced no report — failing closed.\n" + (res.stderr || "").slice(0, 2000));
  process.exit(1);
}
const advisories = Object.values(report.advisories ?? {});
if (!report.metadata) {
  console.error("audit-gate: the audit report has no metadata — failing closed.");
  process.exit(1);
}

const serious = advisories.filter((a) => a.severity === "high" || a.severity === "critical");
const byId = new Map(accepted.map((a) => [a.id, a]));
const problems = [];

for (const a of serious) {
  const ok = byId.get(a.github_advisory_id);
  if (!ok) problems.push(`NEW ${a.severity.toUpperCase()} ${a.github_advisory_id} in ${a.module_name}: ${a.title} (fixed in ${a.patched_versions})`);
  else if (ok.reviewBy < today) problems.push(`EXPIRED acceptance ${ok.id} (${ok.package}) — review was due ${ok.reviewBy}: upgrade, or re-justify with a new date`);
}
const present = new Set(serious.map((a) => a.github_advisory_id));
for (const a of accepted) {
  if (!present.has(a.id)) problems.push(`STALE acceptance ${a.id} (${a.package}) — the advisory is gone; delete the entry`);
}

const m = report.metadata.vulnerabilities;
console.log(`audit-gate: critical ${m.critical}, high ${m.high}, moderate ${m.moderate}, low ${m.low}; ${serious.length - problems.filter((p) => p.startsWith("NEW")).length} high/critical accepted with reasons`);
if (problems.length) {
  console.error("audit-gate FAILED:\n  " + problems.join("\n  "));
  process.exit(1);
}
console.log("audit-gate: OK");
