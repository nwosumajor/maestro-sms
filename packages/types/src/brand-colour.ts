// Brand colour arithmetic, shared by the branding screen (apps/web) and the
// branded email template (apps/api). The platform stores a school's colour as
// integer HSL (`brandHue/Sat/Light`) because that is what the CSS tokens read;
// people and email clients think in hex. ONE definition: the screen's
// readability check and the email header's must agree about the same colour.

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

