// The web app has NO Server Actions. A class of Next.js advisories (Server
// Action denial of service, SSRF on custom servers, unbounded payloads) only
// applies to apps that have them; with none, those stay off the table until
// the framework is upgraded. Mutations go through the BFF (/api/sms/*), which
// is where authentication, step-up and the API's own guards already live.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "../..");
const files: string[] = [];
const walk = (d: string) => {
  for (const n of readdirSync(d)) {
    if (n === "node_modules" || n === ".next" || n === "__tests__") continue;
    const p = join(d, n);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(ts|tsx)$/.test(n)) files.push(p);
  }
};
for (const d of ["app", "components", "lib"]) walk(join(ROOT, d));

describe("no Server Actions", () => {
  it("walked the app", () => expect(files.length).toBeGreaterThan(300));
  it('no file declares "use server"', () => {
    const offenders = files.filter((f) => /^\s*["']use server["']/m.test(readFileSync(f, "utf8"))).map((f) => f.slice(ROOT.length + 1));
    expect(offenders).toEqual([]);
  });
});
