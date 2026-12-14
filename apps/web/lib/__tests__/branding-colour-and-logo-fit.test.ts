import { isValidLogoDimensions } from "@sms/types";
import {
  BRAND_SWATCHES, hexToHsl, hslToHex, PLATFORM_BRAND, READABLE_CONTRAST, readability, readableVariant,
} from "../brand-colour";
import { findContentBox, planLogoFit } from "../logo-fit";

describe("brand colour", () => {
  it("hex and HSL convert both ways", () => {
    expect(hexToHsl("#ffffff")).toEqual({ h: 0, s: 0, l: 100 });
    expect(hexToHsl("000")).toEqual({ h: 0, s: 0, l: 0 });
    expect(hexToHsl("#ff0000")).toEqual({ h: 0, s: 100, l: 50 });
    expect(hexToHsl("not a colour")).toBeNull();
    for (const hex of ["#1a5e8c", "#7b1e3a", "#2e7d32", "#c49a00"]) {
      const back = hslToHex(hexToHsl(hex)!);
      // integer HSL loses a little: within 3 per channel
      for (let i = 1; i < 7; i += 2) {
        expect(Math.abs(parseInt(back.slice(i, i + 2), 16) - parseInt(hex.slice(i, i + 2), 16))).toBeLessThanOrEqual(3);
      }
    }
  });

  // The chart is what a school clicks without thinking; every colour on it
  // must give readable white button text, or the chart teaches a bad choice.
  it("every colour on the chart is readable under white button text", () => {
    const unreadable = BRAND_SWATCHES.flatMap((f) => f.colours)
      .filter((c) => readability(c).light < READABLE_CONTRAST)
      .map((c) => `${c.name} ${readability(c).light.toFixed(2)}`);
    expect(unreadable).toEqual([]);
    expect(BRAND_SWATCHES.flatMap((f) => f.colours).length).toBeGreaterThanOrEqual(30);
  });

  it("offers the nearest readable shade for a pale colour, and nothing for a good one", () => {
    expect(readableVariant(PLATFORM_BRAND)).toBeNull();
    const pale = { h: 50, s: 90, l: 70 };
    const fix = readableVariant(pale)!;
    expect(fix.h).toBe(50);
    expect(fix.l).toBeLessThan(70);
    expect(readability(fix).light).toBeGreaterThanOrEqual(READABLE_CONTRAST);
    expect(readability({ ...fix, l: fix.l + 1 }).light).toBeLessThan(READABLE_CONTRAST);
  });
});

describe("logo fitting", () => {
  it.each([[100, 100], [4000, 1000], [300, 1200], [6000, 6000], [1, 900], [3000, 2999]])(
    "a %ix%i image becomes a square the server accepts",
    (w, h) => {
      const p = planLogoFit({ w, h });
      expect(isValidLogoDimensions(p.side, p.side)).toBe(true);
      // the artwork fits inside, centred, aspect kept, nothing cut off
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(p.y).toBeGreaterThanOrEqual(0);
      expect(p.x + p.w).toBeLessThanOrEqual(p.side);
      expect(p.y + p.h).toBeLessThanOrEqual(p.side);
      expect(Math.abs(p.w / p.h - w / h)).toBeLessThan(0.05 * Math.max(1, w / h));
    },
  );

  const image = (w: number, h: number, paint: (x: number, y: number) => [number, number, number, number]) => {
    const px = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px.set(paint(x, y), (y * w + x) * 4);
    return px;
  };

  it("trims transparent margins to the artwork", () => {
    const px = image(100, 60, (x, y) => (x >= 30 && x < 70 && y >= 10 && y < 50 ? [200, 0, 0, 255] : [0, 0, 0, 0]));
    const r = findContentBox(px, 100, 60);
    expect(r.hasAlpha).toBe(true);
    expect(r.box).toEqual({ x: 30, y: 10, w: 40, h: 40 });
  });

  it("trims a white border on an opaque image and pads with that white", () => {
    const px = image(80, 80, (x, y) => (x >= 20 && x < 60 && y >= 25 && y < 55 ? [20, 40, 120, 255] : [252, 252, 252, 255]));
    const r = findContentBox(px, 80, 80);
    expect(r.hasAlpha).toBe(false);
    expect(r.box).toEqual({ x: 20, y: 25, w: 40, h: 30 });
    expect(r.background).toEqual([252, 252, 252]);
  });

  it("never trims by guess: a picture whose corners differ is kept whole", () => {
    const px = image(50, 50, (x, y) => [x * 5, y * 5, 100, 255]);
    expect(findContentBox(px, 50, 50).box).toEqual({ x: 0, y: 0, w: 50, h: 50 });
  });
});
