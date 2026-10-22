/**
 * A button the Content-Security-Policy silently ignores.
 *
 * The manual and every runbook carried a "Download PDF / print" button written
 * as `onclick="window.print()"`. The app's policy runs only scripts that carry
 * the page's nonce (`script-src 'self' 'nonce-…' 'strict-dynamic'`, no
 * 'unsafe-inline'), and an inline event handler can never carry one — so the
 * browser dropped it without a word, and the button did nothing at all. The
 * `?print=1` auto-print script beside it was blocked the same way.
 *
 * Download is now a plain link to the generated PDF (no script needed); Print is
 * a listener in the document's own script, which the route stamps with the
 * request's nonce.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { MANUAL_HTML } from "../../app/manual/manual-html";
import { RUNBOOKS } from "../../app/runbooks/runbook-html";

const DOCS: Array<[string, string]> = [["manual", MANUAL_HTML], ...Object.entries(RUNBOOKS).map(([k, b]) => [k, b.html] as [string, string])];

describe("the documents served inside the app work under its CSP", () => {
  it("found every document", () => {
    expect(DOCS.length).toBeGreaterThanOrEqual(4);
  });

  it.each(DOCS)("%s carries no inline event handler (the policy drops them)", (_name, html) => {
    expect(html).not.toMatch(/\son[a-z]+\s*=\s*["']/i);
    expect(html).not.toMatch(/href\s*=\s*["']javascript:/i);
  });

  it.each(DOCS)("%s offers a real PDF link, not a script, for Download", (name, html) => {
    const href = /<a href="([^"]+)" download>Download PDF<\/a>/.exec(html)?.[1];
    expect(href).toBe(name === "manual" ? "/manual?format=pdf" : `/runbooks/${name}.pdf`);
  });

  it("each route stamps the request's nonce on the document's scripts", () => {
    for (const f of ["app/manual/route.ts", "app/runbooks/[doc]/route.ts"]) {
      const src = readFileSync(path.join(process.cwd(), f), "utf8");
      expect(src).toMatch(/req\.headers\.get\("x-nonce"\)/);
      expect(src).toMatch(/\.replace\(\/<script>\/g, `<script nonce="\$\{nonce\}">`\)/);
    }
  });
});
