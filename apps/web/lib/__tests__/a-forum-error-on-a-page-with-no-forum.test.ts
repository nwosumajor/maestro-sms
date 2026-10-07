/**
 * The content item page said "Forum posts could not be loaded" on EVERY item
 * that is not a discussion thread — every lesson, material, quiz and
 * assignment — because it loaded the forum as `: null` for non-threads and
 * then read `null` as "the read failed". A false error on every page is worse
 * than none: readers learn to ignore the red box, including when it is true.
 *
 * Three states: `undefined` (not a thread, nothing to load), `null` (a
 * thread whose posts could not be read), an array. The alert must be tied to
 * the thread case. Comments are stripped so the explanation cannot vouch.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { stripComments } from "../test-support/strip-comments";

const src = stripComments(
  readFileSync(path.join(__dirname, "../../app/(app)/content/[id]/page.tsx"), "utf8"),
);

describe("a forum error on a page with no forum", () => {
  it("does not load a non-thread's forum as a FAILED read", () => {
    // The non-thread branch of the forum load must be `undefined`, not `null`.
    expect(src).toMatch(/FORUM_THREAD"\s*\?\s*await apiGet[\s\S]{0,120}?:\s*undefined/);
  });

  it("shows the forum load failure only for a discussion thread", () => {
    expect(src).toMatch(/content\.type === "FORUM_THREAD" && forum === null && \(\s*<LoadFailure what="Forum posts"/);
  });
});
