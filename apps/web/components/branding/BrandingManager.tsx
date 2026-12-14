"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import type { SchoolBrandingDto, Serialized } from "@sms/types";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { readApiError } from "@/lib/api-error";
import { fitLogo, type FittedLogo } from "@/lib/logo-fit";
import { PLATFORM_BRAND, type Hsl } from "@/lib/brand-colour";
import { BrandColourPicker } from "@/components/branding/BrandColourPicker";

const FONTS = ['"Inter", system-ui, sans-serif', '"Georgia", serif', '"Poppins", sans-serif', '"Roboto Slab", serif', '"system-ui", sans-serif'];

export function BrandingManager({ initial, slug, schoolName }: { initial: Serialized<SchoolBrandingDto>; slug: string; schoolName: string }) {
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);
  const [logoMsg, setLogoMsg] = React.useState<string | null>(null);
  const [themeMsg, setThemeMsg] = React.useState<string | null>(null);
  const fileRef = React.useRef<HTMLInputElement>(null);
  const [file, setFile] = React.useState<File | null>(null);
  const [trim, setTrim] = React.useState(true);
  const [fitted, setFitted] = React.useState<FittedLogo | null>(null);
  const [colour, setColour] = React.useState<Hsl>({
    h: initial.brandHue ?? PLATFORM_BRAND.h,
    s: initial.brandSat ?? PLATFORM_BRAND.s,
    l: initial.brandLight ?? PLATFORM_BRAND.l,
  });
  const [font, setFont] = React.useState(initial.fontFamily ?? FONTS[0]);

  // Fit the chosen image as soon as it is picked (and again if "trim" changes),
  // so the school SEES the result before anything is uploaded.
  React.useEffect(() => {
    if (!file) { setFitted(null); return; }
    let cancelled = false;
    setLogoMsg("Preparing your logo…");
    fitLogo(file, { trim })
      .then((f) => {
        if (cancelled) return;
        setFitted(f);
        setLogoMsg(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setFitted(null);
        setLogoMsg(err instanceof Error ? err.message : "Could not read the image.");
      });
    return () => { cancelled = true; };
  }, [file, trim]);

  const saveTheme = async () => {
    setBusy(true); setThemeMsg(null);
    const res = await fetch("/api/sms/schools/branding/theme", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brandHue: colour.h, brandSat: colour.s, brandLight: colour.l, fontFamily: font }),
    });
    setBusy(false);
    setThemeMsg(res.ok ? "Theme saved — everyone in your school sees it on their next page." : await readApiError(res));
    router.refresh();
  };

  const upload = async () => {
    if (!fitted) { setLogoMsg("Choose an image first."); return; }
    setBusy(true); setLogoMsg(null);
    // The server still checks the bytes (shape, size, real PNG/JPEG) — this
    // upload is simply already the shape it asks for.
    const res = await fetch("/api/sms/schools/branding/logo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contentType: fitted.contentType, dataBase64: fitted.dataUrl }),
    });
    setBusy(false);
    if (res.ok) {
      setFile(null);
      if (fileRef.current) fileRef.current.value = "";
      setLogoMsg("Logo uploaded — it now appears across your school's portal, on the login page, certificates and report cards.");
    } else {
      setLogoMsg(await readApiError(res));
    }
    router.refresh();
  };

  const remove = async () => {
    setBusy(true); setLogoMsg(null);
    const res = await fetch("/api/sms/schools/branding/logo", { method: "DELETE" });
    setBusy(false);
    setLogoMsg(res.ok ? "Logo removed." : await readApiError(res));
    router.refresh();
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">School logo</CardTitle>
        <CardDescription>
          Appears in the portal header for everyone in your school, on your branded login page (
          <span className="font-mono">/login?school={slug}</span>) and on generated certificates, ID cards and report
          cards. Choose any PNG, JPEG or WebP image, of any size or shape: it is squared, trimmed and resized for you,
          and you see the result before it is uploaded. A PNG with a transparent background looks best.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-start gap-6">
          <div className="space-y-1.5">
            <Label>Current</Label>
            {initial.logoUrl ? (
              // eslint-disable-next-line @next/next/no-img-element -- tenant logo from storage
              <img src={initial.logoUrl} alt="Current school logo" className="h-24 w-24 rounded-md border border-border object-contain" />
            ) : (
              <div className="flex h-24 w-24 items-center justify-center rounded-md border border-dashed border-border text-xs text-muted-foreground">No logo</div>
            )}
          </div>
          {fitted && (
            <div className="space-y-1.5">
              <Label>New logo, as it will appear</Label>
              <div className="flex items-end gap-3">
                {/* eslint-disable-next-line @next/next/no-img-element -- local preview blob */}
                <img src={fitted.dataUrl} alt="New logo on a light background" className="h-24 w-24 rounded-md border border-border bg-white object-contain" />
                {/* eslint-disable-next-line @next/next/no-img-element -- local preview blob */}
                <img src={fitted.dataUrl} alt="New logo on a dark background" className="h-24 w-24 rounded-md border border-border bg-zinc-900 object-contain" />
                {/* eslint-disable-next-line @next/next/no-img-element -- local preview blob */}
                <img src={fitted.dataUrl} alt="New logo at header size" className="h-8 w-8 rounded border border-border bg-white object-contain" />
              </div>
              <ul className="max-w-md list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                {fitted.notes.map((n) => <li key={n}>{n}</li>)}
              </ul>
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <input
            aria-label="Choose a logo image"
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif,image/bmp"
            className="text-sm"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
          <label className="flex items-center gap-1.5 text-sm">
            <input type="checkbox" checked={trim} onChange={(e) => setTrim(e.target.checked)} />
            Trim empty margins
          </label>
          <Button size="sm" disabled={busy || !fitted} onClick={upload}>{busy ? "Uploading…" : "Upload this logo"}</Button>
          {initial.logoKey && <Button size="sm" variant="outline" disabled={busy} onClick={remove}>Remove current</Button>}
        </div>
        {logoMsg && <p className="text-sm text-muted-foreground" role="status">{logoMsg}</p>}
      </CardContent>

      <CardHeader className="border-t border-border">
        <CardTitle className="text-base">Brand colour and font</CardTitle>
        <CardDescription>Used for buttons, links and highlights across your school&apos;s app. Try colours freely: nothing changes until you press Save.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <BrandColourPicker value={colour} onChange={setColour} schoolName={schoolName} />
        <div className="flex flex-wrap items-end gap-4 border-t border-border pt-4">
          <div className="space-y-1.5">
            <Label htmlFor="brand-font">Font</Label>
            <select id="brand-font" value={font} onChange={(e) => setFont(e.target.value)} className="h-9 rounded-md border border-input bg-background px-3 text-sm" style={{ fontFamily: font }}>
              {FONTS.map((fnt) => <option key={fnt} value={fnt} style={{ fontFamily: fnt }}>{fnt.split(",")[0].replace(/"/g, "")}</option>)}
            </select>
          </div>
          <p className="text-sm" style={{ fontFamily: font }}>The quick brown fox jumps over the lazy dog.</p>
        </div>
        <div className="flex items-center gap-3">
          <Button disabled={busy} onClick={saveTheme}>Save colour and font</Button>
          {themeMsg && <p className="text-sm text-muted-foreground" role="status">{themeMsg}</p>}
        </div>
      </CardContent>
    </Card>
  );
}
