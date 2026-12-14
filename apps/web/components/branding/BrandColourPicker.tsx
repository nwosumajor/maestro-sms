"use client";

import * as React from "react";
import {
  BRAND_SWATCHES,
  hexToHsl,
  hslToHex,
  PLATFORM_BRAND,
  READABLE_CONTRAST,
  readability,
  readableVariant,
  shadesOf,
  themedPrimary,
  type Hsl,
} from "@/lib/brand-colour";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const css = (c: Hsl) => `hsl(${c.h} ${c.s}% ${c.l}%)`;
const same = (a: Hsl, b: Hsl) => a.h === b.h && a.s === b.s && a.l === b.l;

/**
 * Brand colour, three ways in: pick from a colour chart, paste a hex code from
 * the school's letterhead or crest, or fine-tune with sliders. Every change is
 * previewed as the app will actually paint it — light AND dark theme — with a
 * readability check on the button text, because a pale brand colour under
 * white text is the commonest way a school's portal becomes hard to use.
 */
export function BrandColourPicker({ value, onChange, schoolName }: { value: Hsl; onChange: (c: Hsl) => void; schoolName: string }) {
  const [hexDraft, setHexDraft] = React.useState(hslToHex(value));
  React.useEffect(() => { setHexDraft(hslToHex(value)); }, [value]);
  const set = (c: Hsl) => onChange({ h: Math.round(c.h), s: Math.round(c.s), l: Math.round(c.l) });
  const r = readability(value);
  const fix = readableVariant(value);
  const themed = themedPrimary(value);
  const hexValid = hexToHsl(hexDraft) !== null;

  return (
    <div className="space-y-5">
      {/* 1. The chart */}
      <div className="space-y-2">
        <Label>Colour chart</Label>
        <p className="text-xs text-muted-foreground">Click a colour to try it. Nothing changes for your school until you press Save.</p>
        <div className="space-y-2">
          {BRAND_SWATCHES.map((fam) => (
            <div key={fam.family} className="flex flex-wrap items-center gap-2">
              <span className="w-36 shrink-0 text-xs text-muted-foreground">{fam.family}</span>
              {fam.colours.map((c) => (
                <button
                  key={c.name}
                  type="button"
                  title={`${c.name} · ${hslToHex(c)}`}
                  aria-label={`${c.name} ${hslToHex(c)}`}
                  aria-pressed={same(c, value)}
                  onClick={() => set(c)}
                  className={`h-9 w-9 rounded-md border border-border shadow-xs transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${same(c, value) ? "ring-2 ring-offset-2 ring-foreground" : ""}`}
                  style={{ background: css(c) }}
                />
              ))}
            </div>
          ))}
        </div>
      </div>

      {/* 2. Shades of the current colour */}
      <div className="space-y-2">
        <Label>Lighter or darker</Label>
        <div className="flex flex-wrap gap-1.5">
          {shadesOf(value).map((c) => {
            const ok = readability(c).light >= READABLE_CONTRAST;
            return (
              <button
                key={c.l}
                type="button"
                title={`${hslToHex(c)}${ok ? "" : " — too light for white text"}`}
                aria-label={`Shade ${hslToHex(c)}`}
                onClick={() => set(c)}
                className={`flex h-9 w-12 items-end justify-end rounded-md border border-border p-0.5 text-[10px] font-semibold ${c.l === value.l ? "ring-2 ring-offset-2 ring-foreground" : ""}`}
                style={{ background: css(c), color: "#fff" }}
              >
                {ok ? null : <span className="rounded bg-black/70 px-1 text-[10px] font-bold leading-4 text-white">!</span>}
              </button>
            );
          })}
        </div>
        <p className="text-xs text-muted-foreground">Shades marked <span className="rounded bg-black/70 px-1 font-bold text-white">!</span> are too light: white button text on them is hard to read.</p>
      </div>

      {/* 3. Exact colour */}
      <div className="flex flex-wrap items-end gap-4">
        <div className="space-y-1.5">
          <Label htmlFor="brand-picker">Any colour</Label>
          <input
            id="brand-picker"
            type="color"
            value={hslToHex(value)}
            onChange={(e) => { const c = hexToHsl(e.target.value); if (c) set(c); }}
            className="h-10 w-16 cursor-pointer rounded-md border border-input bg-card p-1"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="brand-hex">Hex code</Label>
          <Input
            id="brand-hex"
            value={hexDraft}
            onChange={(e) => { setHexDraft(e.target.value); const c = hexToHsl(e.target.value); if (c) set(c); }}
            placeholder="#1A5E8C"
            className={`w-32 font-mono ${hexValid ? "" : "border-destructive"}`}
            aria-invalid={!hexValid}
          />
        </div>
        <Button type="button" size="sm" variant="outline" onClick={() => set(PLATFORM_BRAND)}>Reset to default</Button>
      </div>
      {!hexValid && <p className="text-xs text-destructive">Type a hex code like #1A5E8C (from your letterhead or crest).</p>}

      <div className="grid gap-3 sm:grid-cols-3">
        <Slider label="Hue" min={0} max={360} value={value.h} onChange={(h) => set({ ...value, h })}
          track="linear-gradient(to right,hsl(0 80% 45%),hsl(60 80% 45%),hsl(120 80% 45%),hsl(180 80% 45%),hsl(240 80% 45%),hsl(300 80% 45%),hsl(360 80% 45%))" />
        <Slider label="Strength" min={0} max={100} value={value.s} onChange={(s) => set({ ...value, s })}
          track={`linear-gradient(to right,hsl(${value.h} 0% ${value.l}%),hsl(${value.h} 100% ${value.l}%))`} />
        <Slider label="Lightness" min={5} max={90} value={value.l} onChange={(l) => set({ ...value, l })}
          track={`linear-gradient(to right,hsl(${value.h} ${value.s}% 5%),hsl(${value.h} ${value.s}% 50%),hsl(${value.h} ${value.s}% 90%))`} />
      </div>

      {/* 4. Live preview, as the app paints it */}
      <div className="space-y-2">
        <Label>Preview</Label>
        <div className="grid gap-3 sm:grid-cols-2">
          <Preview theme="Light" bg="#ffffff" fg="#1d2429" muted="#5b6770" primary={themed.light} onPrimary="#ffffff" schoolName={schoolName} />
          <Preview theme="Dark" bg="#0c0c0e" fg="#f2f2f2" muted="#9aa0a6" primary={themed.dark} onPrimary="#111114" schoolName={schoolName} />
        </div>
        <div className={`rounded-md border p-2 text-sm ${r.light >= READABLE_CONTRAST ? "border-emerald-600/40 text-emerald-700 dark:text-emerald-400" : "border-amber-600/50 text-amber-700 dark:text-amber-400"}`}>
          {r.light >= READABLE_CONTRAST ? (
            <>Readable: button text contrast {r.light.toFixed(1)}:1 (needs {READABLE_CONTRAST}:1).</>
          ) : (
            <span className="flex flex-wrap items-center gap-2">
              Hard to read: white text on this colour is only {r.light.toFixed(1)}:1 (needs {READABLE_CONTRAST}:1).
              {fix && (
                <Button type="button" size="sm" variant="outline" className="h-7" onClick={() => set(fix)}>
                  Use the nearest readable shade ({hslToHex(fix)})
                </Button>
              )}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

function Slider({ label, min, max, value, onChange, track }: { label: string; min: number; max: number; value: number; onChange: (n: number) => void; track: string }) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <Label>{label}</Label>
        <span className="font-mono text-xs text-muted-foreground">{value}</span>
      </div>
      <input
        aria-label={label}
        type="range"
        min={min}
        max={max}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="h-3 w-full cursor-pointer appearance-none rounded-full border border-border"
        style={{ background: track }}
      />
    </div>
  );
}

function Preview({ theme, bg, fg, muted, primary, onPrimary, schoolName }: { theme: string; bg: string; fg: string; muted: string; primary: Hsl; onPrimary: string; schoolName: string }) {
  return (
    <div className="overflow-hidden rounded-lg border border-border" style={{ background: bg, color: fg }}>
      <div className="flex items-center justify-between px-3 py-2 text-sm font-semibold" style={{ background: css(primary), color: onPrimary }}>
        <span className="truncate">{schoolName || "Your school"}</span>
        <span className="text-[10px] font-normal opacity-80">{theme} theme</span>
      </div>
      <div className="space-y-2 p-3 text-sm">
        <div className="flex items-center gap-2">
          <span className="inline-block w-1 self-stretch rounded" style={{ background: css(primary) }} />
          <span>Dashboard</span>
        </div>
        <p style={{ color: muted }} className="text-xs">
          Fees due this term · <span style={{ color: css(primary), textDecoration: "underline" }}>View invoices</span>
        </p>
        <div className="flex flex-wrap gap-2">
          <span className="rounded-md px-3 py-1.5 text-xs font-medium" style={{ background: css(primary), color: onPrimary }}>Save changes</span>
          <span className="rounded-md border px-3 py-1.5 text-xs" style={{ borderColor: css(primary), color: css(primary) }}>Cancel</span>
        </div>
      </div>
    </div>
  );
}
