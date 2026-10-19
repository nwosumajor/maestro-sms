/**
 * Static images are served as PRE-BUILT WebP variants (`pnpm --filter @sms/web
 * build:images`), not resized at request time. That only works while the
 * committed variants match their sources, so this gate fails when:
 *
 *   - a file in public/images has no manifest entry (a new photo nobody built —
 *     the loader would hand the browser the full-size original),
 *   - a source changed after it was built (the page would show the OLD photo),
 *   - a variant the manifest names is missing on disk (a broken picture),
 *   - public/_img holds a file nothing names (dead weight in every image),
 *   - a variant is wider than its source (an upscale is the same pixels, larger).
 *
 * Every failure names the fix. Read from disk, never by importing the generated
 * module alone: the question is whether the files agree with it.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { IMAGE_MANIFEST } from "../images/manifest";
import { MARK_WIDTHS, PHOTO_WIDTHS, OUT_DIR_PUBLIC, SOURCE_DIR_PUBLIC } from "../images/widths.mjs";
import loader from "../images/loader";

const pub = join(__dirname, "..", "..", "public");
const FIX = "run `pnpm --filter @sms/web build:images` and commit the result";
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const manifest = IMAGE_MANIFEST as Readonly<Record<string, (typeof IMAGE_MANIFEST)[keyof typeof IMAGE_MANIFEST]>>;

const sources = readdirSync(join(pub, SOURCE_DIR_PUBLIC)).filter((f) => /\.(jpe?g|png)$/i.test(f));
const built = readdirSync(join(pub, OUT_DIR_PUBLIC));

describe("static images are pre-built and current", () => {
  it("found something to check", () => {
    // A walk that finds nothing must not pass.
    expect(sources.length).toBeGreaterThan(10);
    expect(built.length).toBeGreaterThan(sources.length);
  });

  it("every source has a manifest entry, built from the bytes on disk today", () => {
    const problems: string[] = [];
    for (const f of sources) {
      const key = `/${SOURCE_DIR_PUBLIC}/${f}`;
      const entry = manifest[key];
      if (!entry) problems.push(`${key} has never been built — ${FIX}`);
      else if (entry.sourceSha !== sha(readFileSync(join(pub, SOURCE_DIR_PUBLIC, f)))) {
        problems.push(`${key} changed since it was built — ${FIX}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("every variant the manifest names exists, and nothing else is in public/_img", () => {
    const named = new Set<string>();
    const problems: string[] = [];
    for (const [key, entry] of Object.entries(manifest)) {
      for (const v of entry.variants) {
        const file = v.url.replace(`/${OUT_DIR_PUBLIC}/`, "");
        named.add(file);
        if (!existsSync(join(pub, OUT_DIR_PUBLIC, file))) problems.push(`${key}: ${v.url} is missing — ${FIX}`);
        if (v.w > entry.width) problems.push(`${key}: a ${v.w}px variant of a ${entry.width}px source is an upscale`);
      }
      if (!existsSync(join(pub, key))) problems.push(`${key} is in the manifest but its source is gone — ${FIX}`);
    }
    for (const f of built) if (!named.has(f)) problems.push(`public/${OUT_DIR_PUBLIC}/${f} is named by nothing — ${FIX}`);
    expect(problems).toEqual([]);
  });

  it("the loader serves the smallest variant that covers the width asked for, and never the original", () => {
    const hero = manifest["/images/hero-1.jpg"];
    expect(loader({ src: "/images/hero-1.jpg", width: PHOTO_WIDTHS[0] })).toBe(hero.variants[0].url);
    expect(loader({ src: "/images/hero-1.jpg", width: 600 })).toBe(hero.variants.find((v) => v.w >= 600)!.url);
    // Wider than any variant: the largest, which is the source's own width.
    expect(loader({ src: "/images/hero-1.jpg", width: 4000 })).toBe(hero.variants[hero.variants.length - 1].url);
    expect(hero.variants[hero.variants.length - 1].w).toBe(hero.width);
    // A mark asked for at 2x of 32px gets the 64 or 128 file, not the 434px PNG.
    const mark = loader({ src: "/images/platform-mark.png", width: MARK_WIDTHS[1] });
    expect(mark.startsWith(`/${OUT_DIR_PUBLIC}/`)).toBe(true);
  });

  it("every srcset width <Image> can ask for resolves to a pre-built file", () => {
    for (const [key] of Object.entries(manifest)) {
      for (const w of [...MARK_WIDTHS, ...PHOTO_WIDTHS]) {
        expect(loader({ src: key, width: w }).startsWith(`/${OUT_DIR_PUBLIC}/`)).toBe(true);
      }
    }
  });
});
