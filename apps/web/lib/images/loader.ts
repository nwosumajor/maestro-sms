// The custom <Image> loader (next.config `images.loaderFile`).
//
// Maps the width <Image> asks for to a variant `build:images` already wrote —
// the smallest one at least that wide, else the largest — so a static image is
// never resized at request time and the web tier needs no `sharp`.
//
// A src that is not in the manifest is returned unchanged. That is not a path
// any page should take: `images-are-prebuilt.test.ts` fails if a source in
// public/images is missing from the manifest, and remote tenant logos stay
// plain <img> (they are signed URLs, unknowable at build time).
import { IMAGE_MANIFEST, type PrebuiltSrc } from "./manifest";

export default function prebuiltImageLoader({ src, width }: { src: string; width: number; quality?: number }): string {
  const entry = (IMAGE_MANIFEST as Readonly<Record<string, (typeof IMAGE_MANIFEST)[PrebuiltSrc] | undefined>>)[src];
  if (!entry || entry.variants.length === 0) return src;
  const fit = entry.variants.find((v) => v.w >= width) ?? entry.variants[entry.variants.length - 1];
  return fit.url;
}
