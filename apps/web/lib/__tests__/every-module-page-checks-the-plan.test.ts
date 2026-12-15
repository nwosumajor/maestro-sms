/**
 * Every page behind a module-tagged nav entry checks the school's PLAN.
 *
 * The nav hides a section whose module the school's plan does not include, and
 * the API 404s its routes. The pages checked only the permission, so a typed or
 * bookmarked URL opened the section anyway: `/cbt` on a Standard school drew an
 * empty exam console whose every form failed on Save. Only `/admin/admissions`
 * had a module check, written by hand.
 *
 * The set is READ FROM THE NAV, not kept here, so a new module page cannot be
 * forgotten: tag it with `module:` in the nav and this demands the matching
 * `requireModule(user, MODULES.X)` in its page. Comments are stripped, so a
 * comment describing the call cannot vouch for it.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { stripComments } from "../test-support/strip-comments";

const WEB = path.join(__dirname, "../..");
const nav = readFileSync(path.join(WEB, "components/shell/AppShell.tsx"), "utf8");

// `href: "/cbt", …, module: MODULES.CBT` on one nav entry.
const entries = [...nav.matchAll(/href: "([^"]+)"[^}\n]*module: MODULES\.([A-Z_]+)/g)].map((m) => ({
  href: m[1],
  module: m[2],
}));

// The LMS publish flow's own pages, which are not nav entries but are the same module.
const subPages = [
  { href: "/classes/[id]/content", module: "LMS" },
  { href: "/content/[id]", module: "LMS" },
  { href: "/content/approvals", module: "LMS" },
];

// Nav entries with NO module tag, each a decision written down. The gate above
// reads the TAG, so an untagged module page escapes it entirely — /scan did: a
// Standard school drew the scan desk and every scan 404'd behind it. A new
// untagged entry now fails here until somebody says why it is plan-free.
const UNTAGGED: Record<string, string> = {
  "/dashboard": "every school's home",
  "/operator": "platform console — the operator's org is not a school on a plan",
  "/operator/attention": "platform console",
  "/operator/pricing": "platform console",
  "/operator/finance": "platform console",
  "/operator/groups": "platform console",
  "/operator/tenants": "platform console",
  "/operator/jobs": "platform console",
  "/operator/storage": "platform console",
  "/operator/scholarships": "platform console",
  "/operator/question-banks": "platform console",
  "/operator/audit": "platform console",
  "/operator/feedback": "platform console",
  "/games/ultimate": "the platform owner's cross-school arena (game.ultimate.admin), not a school page",
  "/runbooks": "operator documentation",
  "/directory": "always-on directory controller",
  "/admin": "admin overview — always-on (CLAUDE.md)",
  "/announcements": "always-on notifications",
  "/notifications": "always-on",
  "/meetings": "meeting controller carries no module gate",
  "/exams": "exam logistics controller carries no module gate",
  "/billing": "billing is always-on — a school must be able to pay",
  "/scholarships": "scholarship is ALWAYS-ON, open to every plan",
  "/feedback": "always-on",
  "/account": "every user's own account",
  "/help": "always-on",
};
const untagged = [...nav.matchAll(/^\s*\{ key: "[^"]+", label:[^\n]*href: "([^"]+)"[^\n]*$/gm)]
  .filter((m) => !/module: MODULES\./.test(m[0]))
  .map((m) => m[1]!);

describe("a nav entry with no module tag is a decision, not an omission", () => {
  it("found them (a walk that finds nothing passes everything)", () => {
    expect(untagged.length).toBeGreaterThan(10);
  });
  it("each is on the written list, with its reason", () => {
    expect(untagged.filter((h) => !(h in UNTAGGED))).toEqual([]);
  });
});

describe("every module page checks the plan", () => {
  it("found the nav's module-tagged entries (a gate that scans nothing passes everything)", () => {
    expect(entries.length).toBeGreaterThan(20);
  });

  it.each([...entries, ...subPages])("$href requires MODULES.$module", ({ href, module }) => {
    const src = stripComments(readFileSync(path.join(WEB, "app/(app)", href, "page.tsx"), "utf8"));
    expect(src).toMatch(new RegExp(`requireModule\\(\\s*user\\s*,\\s*MODULES\\.${module}\\s*\\)`));
  });
});
