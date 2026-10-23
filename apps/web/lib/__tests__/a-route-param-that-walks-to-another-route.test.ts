/**
 * A page asks the API for the record it names — and nothing else.
 *
 * Next hands a page its route segments DECODED, so `/students/..%2F..%2Fx`
 * arrives as `params.id = "../../x"`, and `/students/${params.id}/profile` would
 * walk the server-side GET to a different route under the viewer's token.
 * `apiGet` refuses a dot segment once for every page; the public verify and
 * careers pages, which build their own fetch, encode what they interpolate.
 */
jest.mock("server-only", () => ({}));
jest.mock("@/lib/apiToken", () => ({ bearerForSession: jest.fn().mockResolvedValue("token") }));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { apiGet } from "@/lib/api";

describe("a route param that walks to another route", () => {
  const fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200, text: async () => "{}" });
  beforeAll(() => {
    global.fetch = fetchMock as never;
  });

  it("refuses a dot segment and sends nothing", async () => {
    for (const p of ["/students/../../operator/tenants/profile", "/payments/./x", "/students/../x?y=1"]) {
      await expect(apiGet(p)).rejects.toThrow(/dot segment/);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still asks for an ordinary record, and a query string may say anything", async () => {
    await apiGet("/students/7d9c/profile?next=../x");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("the public pages that build their own URL encode every param they put in it", () => {
    for (const f of ["app/verify/receipt/[slug]/[code]/page.tsx", "app/verify/card/[slug]/[code]/page.tsx", "app/careers/[slug]/page.tsx"]) {
      const src = readFileSync(join(__dirname, "../..", f), "utf8");
      const raw = src.match(/\$\{params\.[a-zA-Z]+\}/g) ?? [];
      expect({ file: f, unencoded: raw }).toEqual({ file: f, unencoded: [] });
      expect(src).toMatch(/encodeURIComponent\(params\./);
    }
  });
});
