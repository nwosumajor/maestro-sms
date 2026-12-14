// Turn WHATEVER image a school has into the logo the server accepts — square,
// 128–2048px, PNG/JPEG, under 1 MB — in the browser, before upload.
//
// The server's rule stays exactly as it is (it re-checks the bytes); this only
// means a school never meets it. A wide banner logo is not stretched or
// cropped: it is centred on a square with even padding, which is what every
// place the logo appears (the header tile, the login page, the PDF embeds) was
// going to show anyway.
import { LOGO_MAX_SIDE_PX } from "@sms/types";

/** Output side for a normal logo; a larger original gets up to this. */
export const LOGO_OUTPUT_MIN = 512;
export const LOGO_OUTPUT_MAX = 1024;
/** Space left around the artwork, per side, as a fraction of the square. */
export const LOGO_PADDING = 0.06;
/** Leave margin under the server's 1 MB limit for base64/JSON framing. */
export const LOGO_TARGET_BYTES = 900_000;
/** What we will try to read at all. A phone photo is ~5–12 MB. */
export const LOGO_INPUT_MAX_BYTES = 25_000_000;
/** Below this the original is too small to look sharp, whatever we do. */
export const LOGO_SOFT_BELOW_PX = 200;

export interface Box { x: number; y: number; w: number; h: number }

/**
 * Where the artwork actually is: the box outside which every pixel is
 * "background" — transparent when the image has transparency, otherwise close
 * to the colour of the corners (a logo on a white JPEG). Returns the whole
 * image when there is no clear background, so nothing is ever trimmed by guess.
 */
export function findContentBox(px: Uint8ClampedArray, width: number, height: number): { box: Box; hasAlpha: boolean; background: [number, number, number] } {
  const at = (x: number, y: number) => (y * width + x) * 4;
  let hasAlpha = false;
  for (let i = 3; i < px.length; i += 4) if (px[i] < 250) { hasAlpha = true; break; }

  const corners = [at(0, 0), at(width - 1, 0), at(0, height - 1), at(width - 1, height - 1)];
  const c0 = corners[0];
  const background: [number, number, number] = [px[c0], px[c0 + 1], px[c0 + 2]];
  const near = (i: number, tol: number) =>
    Math.abs(px[i] - background[0]) <= tol && Math.abs(px[i + 1] - background[1]) <= tol && Math.abs(px[i + 2] - background[2]) <= tol;
  const uniformCorners = corners.every((i) => near(i, 16));

  const isBackground = hasAlpha
    ? (i: number) => px[i + 3] <= 8
    : uniformCorners
      ? (i: number) => near(i, 24)
      : () => false;

  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!isBackground(at(x, y))) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  const box = maxX < 0 ? { x: 0, y: 0, w: width, h: height } : { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
  return { box, hasAlpha, background };
}

/** The square to draw onto, and where the artwork sits inside it. */
export function planLogoFit(content: { w: number; h: number }, side?: number): { side: number; x: number; y: number; w: number; h: number } {
  const longest = Math.max(content.w, content.h);
  const s = side ?? Math.min(LOGO_OUTPUT_MAX, LOGO_MAX_SIDE_PX, Math.max(LOGO_OUTPUT_MIN, Math.round(longest * (1 + 2 * LOGO_PADDING))));
  const room = s * (1 - 2 * LOGO_PADDING);
  const scale = room / longest;
  const w = Math.max(1, Math.round(content.w * scale));
  const h = Math.max(1, Math.round(content.h * scale));
  return { side: s, x: Math.round((s - w) / 2), y: Math.round((s - h) / 2), w, h };
}

export interface FittedLogo {
  blob: Blob;
  /** The same bytes as a data: URL — shown as the preview AND sent as the upload,
   *  so what the school saw is exactly what is stored. */
  dataUrl: string;
  contentType: "image/png" | "image/jpeg";
  side: number;
  originalWidth: number;
  originalHeight: number;
  trimmed: boolean;
  /** Plain-language notes to show beside the preview. */
  notes: string[];
}

/** Read any common image and return an upload-ready square logo. Throws an
 *  Error whose message is meant for the user. */
export async function fitLogo(file: File, opts: { trim: boolean }): Promise<FittedLogo> {
  if (file.size > LOGO_INPUT_MAX_BYTES) throw new Error("That file is over 25 MB. Choose a smaller image.");
  if (file.type === "image/svg+xml" || /\.svg$/i.test(file.name)) {
    throw new Error("SVG files can't be used directly. Export the logo as a PNG (with a transparent background, if you have one) and choose that.");
  }
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) throw new Error("This file couldn't be read as an image. Use a PNG, JPEG or WebP file.");
  const originalWidth = bmp.width, originalHeight = bmp.height;

  // Work on a copy no larger than 2048px: analysing a 6000px phone photo
  // pixel-by-pixel would freeze the tab for no gain.
  const work = Math.min(1, 2048 / Math.max(originalWidth, originalHeight));
  const ww = Math.max(1, Math.round(originalWidth * work)), wh = Math.max(1, Math.round(originalHeight * work));
  const wc = document.createElement("canvas");
  wc.width = ww; wc.height = wh;
  const wctx = wc.getContext("2d", { willReadFrequently: true });
  if (!wctx) { bmp.close(); throw new Error("Your browser couldn't process the image."); }
  wctx.drawImage(bmp, 0, 0, ww, wh);
  bmp.close();
  const found = findContentBox(wctx.getImageData(0, 0, ww, wh).data, ww, wh);
  const box = opts.trim ? found.box : { x: 0, y: 0, w: ww, h: wh };
  const trimmed = opts.trim && (box.w < ww || box.h < wh);

  const render = async (side: number | undefined, type: "image/png" | "image/jpeg") => {
    const plan = planLogoFit(box, side);
    const c = document.createElement("canvas");
    c.width = plan.side; c.height = plan.side;
    const ctx = c.getContext("2d");
    if (!ctx) throw new Error("Your browser couldn't process the image.");
    if (!found.hasAlpha || type === "image/jpeg") {
      // No transparency: pad with the image's own background so the square
      // shows no seam (a JPEG cannot be transparent at all).
      ctx.fillStyle = found.hasAlpha ? "#ffffff" : `rgb(${found.background.join(",")})`;
      ctx.fillRect(0, 0, plan.side, plan.side);
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(wc, box.x, box.y, box.w, box.h, plan.x, plan.y, plan.w, plan.h);
    const blob = await new Promise<Blob | null>((r) => c.toBlob(r, type, 0.92));
    if (!blob) throw new Error("Your browser couldn't produce the resized image.");
    return { blob, side: plan.side };
  };

  // Largest that fits under the size limit; transparency kept wherever possible.
  const attempts: Array<[number | undefined, "image/png" | "image/jpeg"]> = [
    [undefined, "image/png"], [768, "image/png"], [512, "image/png"],
  ];
  if (!found.hasAlpha) attempts.push([undefined, "image/jpeg"], [512, "image/jpeg"]);
  let out: { blob: Blob; side: number; type: "image/png" | "image/jpeg" } | null = null;
  for (const [side, type] of attempts) {
    const r = await render(side, type);
    if (r.blob.size <= LOGO_TARGET_BYTES) { out = { ...r, type }; break; }
  }
  if (!out) throw new Error("This image is too detailed to fit in 1 MB even when resized. A simpler logo file (flat colours, PNG) will work.");

  const notes: string[] = [];
  if (originalWidth !== originalHeight) notes.push(`Your image was ${originalWidth}×${originalHeight}px; it has been centred on a square so nothing is cut off or stretched.`);
  if (trimmed) notes.push("Empty margins around the logo were trimmed so it fills the space.");
  if (found.hasAlpha && out.type === "image/png") notes.push("The transparent background was kept.");
  if (Math.max(box.w, box.h) / work < LOGO_SOFT_BELOW_PX) notes.push("The original is quite small, so the logo may look slightly soft. A larger original gives a sharper result.");
  notes.push(`Ready to upload: ${out.side}×${out.side}px ${out.type === "image/png" ? "PNG" : "JPEG"}, ${Math.max(1, Math.round(out.blob.size / 1024))} KB.`);

  const finalBlob = out.blob;
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error("Your browser couldn't read the resized image."));
    r.readAsDataURL(finalBlob);
  });

  return { blob: out.blob, dataUrl, contentType: out.type, side: out.side, originalWidth, originalHeight, trimmed, notes };
}
