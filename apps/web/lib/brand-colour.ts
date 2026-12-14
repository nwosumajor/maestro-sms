// The branding screen's half of brand colour: the colour chart and the shade
// row. The arithmetic (hex/HSL, contrast, readable variant) lives in
// @sms/types so the branded email template uses the SAME rule.
import type { Hsl } from "@sms/types";
export {
  contrastRatio, hexToHsl, hslToHex, hslToRgb, PLATFORM_BRAND, READABLE_CONTRAST, readability, readableVariant, themedPrimary,
} from "@sms/types";
export type { Hsl } from "@sms/types";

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
