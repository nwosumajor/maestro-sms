// Every signed-in page renders inside AppShell. The shell is not decoration: it
// mounts the OfflineProvider (the device's queue and connection), the region
// for dates and money, the idle sign-out and the session-wide banners. /sync
// shipped without it and sat on "Reading this device…" for ever — the one page
// whose whole job is to show the queue could not reach it. A page that only
// redirects renders nothing, so it needs no shell.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { stripComments } from "../test-support/strip-comments";

const APP = join(__dirname, "../../app/(app)");
const pages: string[] = [];
const walk = (d: string) => {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) walk(p);
    else if (n === "page.tsx") pages.push(p);
  }
};
walk(APP);

// Deliberately bare, each for a reason — and none of them uses the offline queue.
const BARE: Record<string, string> = {
  "/account/password/page.tsx": "the forced password change: nothing else may be reachable until it is done",
  "/kiosk/page.tsx": "a full-screen corridor display; it keeps its codes in memory, not in the queue",
  "/suspended/page.tsx": "a switched-off school sees the notice and nothing else",
};

describe("every signed-in page is inside the shell", () => {
  it("found the pages (a walk that finds nothing passes everything)", () => {
    expect(pages.length).toBeGreaterThan(100);
  });
  it("renders <AppShell>, or only redirects", () => {
    const outside = pages.filter((p) => !(p.slice(APP.length) in BARE)).filter((p) => {
      const src = stripComments(readFileSync(p, "utf8"));
      return !src.includes("<AppShell") && !(/\bredirect\(/.test(src) && !/return\s*\(?\s*</.test(src));
    });
    expect(outside.map((p) => p.slice(APP.length))).toEqual([]);
  });
  it("a bare page never uses the offline queue (it would find no provider)", () => {
    const users = Object.keys(BARE).filter((rel) => /useOffline|OfflineProvider|SyncList/.test(readFileSync(join(APP, rel), "utf8")));
    expect(users).toEqual([]);
  });
});
