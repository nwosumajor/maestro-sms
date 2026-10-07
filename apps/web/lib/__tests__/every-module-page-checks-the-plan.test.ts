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

describe("every module page checks the plan", () => {
  it("found the nav's module-tagged entries (a gate that scans nothing passes everything)", () => {
    expect(entries.length).toBeGreaterThan(20);
  });

  it.each([...entries, ...subPages])("$href requires MODULES.$module", ({ href, module }) => {
    const src = stripComments(readFileSync(path.join(WEB, "app/(app)", href, "page.tsx"), "utf8"));
    expect(src).toMatch(new RegExp(`requireModule\\(\\s*user\\s*,\\s*MODULES\\.${module}\\s*\\)`));
  });
});
