// Brand colour arithmetic for the branding screen. The platform stores a
// school's colour as integer HSL (`brandHue/Sat/Light`) because that is what
// the CSS tokens read (`--brand-h/s/l` -> `--primary`); people, though, think
// in swatches and hex codes. Everything here converts between the two and
// says whether text on the colour can be READ.

export type Hsl = { h: number; s: number; l: number };

/** The platform's own navy (globals.css `--brand-*`), used for "Reset". */
export const PLATFORM_BRAND: Hsl = { h: 205, s: 68, l: 26 };

/** WCAG AA for normal text. Below this, button labels are hard to read. */
export const READABLE_CONTRAST = 4.5;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

export function hslToRgb({ h, s, l }: Hsl): [number, number, number] {
  const S = clamp(s, 0, 100) / 100, L = clamp(l, 0, 100) / 100;
  const k = (n: number) => (n + ((h % 360) + 360) % 360 / 30) % 12;
  const a = S * Math.min(L, 1 - L);
  const f = (n: number) => L - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
}

export function hslToHex(c: Hsl): string {
  return "#" + hslToRgb(c).map((v) => v.toString(16).padStart(2, "0")).join("");
}

/** "#1a5e8c", "1A5E8C" or "#abc" -> HSL integers, or null if not a colour. */
export function hexToHsl(hex: string): Hsl | null {
  let v = hex.trim().replace(/^#/, "");
  if (/^[0-9a-f]{3}$/i.test(v)) v = v.split("").map((ch) => ch + ch).join("");
  if (!/^[0-9a-f]{6}$/i.test(v)) return null;
  const r = parseInt(v.slice(0, 2), 16) / 255, g = parseInt(v.slice(2, 4), 16) / 255, b = parseInt(v.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  const l = (max + min) / 2;
  let h = 0, s = 0;
  if (d !== 0) {
    s = d / (1 - Math.abs(2 * l - 1));
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
  }
  return { h: Math.round((h + 360) % 360), s: Math.round(s * 100), l: Math.round(l * 100) };
}

function luminance([r, g, b]: [number, number, number]): number {
  const ch = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
}

export function contrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * What the app actually paints, in each theme — mirrored from globals.css:
 * light `--primary` is the colour itself under WHITE text; dark `--primary` is
 * `h, s-16%, 48%` under near-black text (240 6% 7%). Keep in step with the CSS.
 */
export function themedPrimary(c: Hsl): { light: Hsl; dark: Hsl } {
  return { light: c, dark: { h: c.h, s: Math.max(0, c.s - 16), l: 48 } };
}

export function readability(c: Hsl): { light: number; dark: number } {
  const t = themedPrimary(c);
  return {
    light: contrastRatio(hslToRgb(t.light), [255, 255, 255]),
    dark: contrastRatio(hslToRgb(t.dark), hslToRgb({ h: 240, s: 6, l: 7 })),
  };
}

/** The nearest lightness (keeping hue and saturation) whose white button text
 *  is readable, or null if the colour already is. */
export function readableVariant(c: Hsl): Hsl | null {
  if (readability(c).light >= READABLE_CONTRAST) return null;
  for (let l = c.l - 1; l >= 5; l--) {
    const v = { ...c, l };
    if (readability(v).light >= READABLE_CONTRAST) return v;
  }
  return { ...c, l: 20 };
}

/** A colour chart of the colours schools actually use, by family. */
export const BRAND_SWATCHES: Array<{ family: string; colours: Array<{ name: string } & Hsl> }> = [
  { family: "Blues", colours: [
    { name: "Navy", h: 220, s: 70, l: 22 }, { name: "MajorGBN navy", h: 205, s: 68, l: 26 },
    { name: "Royal blue", h: 224, s: 76, l: 40 }, { name: "Cobalt", h: 215, s: 80, l: 38 },
    { name: "Sky blue", h: 200, s: 75, l: 36 }, { name: "Teal", h: 184, s: 70, l: 28 },
  ] },
  { family: "Greens", colours: [
    { name: "Forest", h: 140, s: 55, l: 22 }, { name: "Emerald", h: 152, s: 65, l: 30 },
    { name: "Green", h: 130, s: 50, l: 32 }, { name: "Olive", h: 75, s: 45, l: 28 },
    { name: "Jade", h: 165, s: 60, l: 28 }, { name: "Nigerian green", h: 145, s: 100, l: 26 },
  ] },
  { family: "Reds & maroons", colours: [
    { name: "Maroon", h: 350, s: 65, l: 25 }, { name: "Burgundy", h: 345, s: 60, l: 30 },
    { name: "Crimson", h: 350, s: 75, l: 40 }, { name: "Red", h: 0, s: 70, l: 42 },
    { name: "Brick", h: 10, s: 60, l: 38 }, { name: "Wine", h: 330, s: 55, l: 28 },
  ] },
  { family: "Purples", colours: [
    { name: "Royal purple", h: 270, s: 55, l: 32 }, { name: "Violet", h: 260, s: 60, l: 42 },
    { name: "Plum", h: 290, s: 40, l: 30 }, { name: "Indigo", h: 245, s: 55, l: 35 },
    { name: "Magenta", h: 315, s: 60, l: 36 }, { name: "Lavender", h: 255, s: 45, l: 45 },
  ] },
  { family: "Golds, oranges & browns", colours: [
    { name: "Gold", h: 42, s: 80, l: 32 }, { name: "Mustard", h: 45, s: 70, l: 30 },
    { name: "Orange", h: 24, s: 85, l: 38 }, { name: "Rust", h: 18, s: 70, l: 34 },
    { name: "Brown", h: 25, s: 45, l: 26 }, { name: "Chocolate", h: 20, s: 50, l: 20 },
  ] },
  { family: "Neutrals", colours: [
    { name: "Charcoal", h: 210, s: 12, l: 22 }, { name: "Slate", h: 215, s: 20, l: 32 },
    { name: "Graphite", h: 220, s: 8, l: 30 }, { name: "Black", h: 0, s: 0, l: 10 },
    { name: "Steel", h: 205, s: 18, l: 38 }, { name: "Stone", h: 30, s: 8, l: 32 },
  ] },
];

/** Nine shades of one colour, darkest first — the "fine-tune" row. */
export function shadesOf(c: Hsl): Hsl[] {
  return [14, 20, 26, 32, 38, 44, 50, 58, 66].map((l) => ({ h: c.h, s: c.s, l }));
}
