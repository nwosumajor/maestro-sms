import Image, { type ImageProps } from "next/image";
import { IMAGE_MANIFEST, type PrebuiltSrc } from "@/lib/images/manifest";

/**
 * A platform image from public/images, served as a pre-built WebP at the width
 * the screen needs (see `lib/images/loader.ts`). The one way to put a static
 * image on a page: `src` accepts only pre-built paths, and the intrinsic size
 * comes from the manifest, so it cannot disagree with the file.
 *
 *   - `fill` for a background that covers its (positioned) parent;
 *   - `sizes` whenever it is not a fixed-size mark — without it the browser
 *     assumes the image is as wide as the screen and fetches accordingly.
 *
 * Remote tenant logos are NOT this: they are signed storage URLs, unknowable at
 * build time, and stay a plain <img> with a written exception.
 */
export function StaticImage({
  src,
  alt,
  fill,
  ...rest
}: Omit<ImageProps, "src" | "width" | "height"> & { src: PrebuiltSrc }) {
  const { width, height } = IMAGE_MANIFEST[src];
  return fill ? (
    <Image src={src} alt={alt} fill {...rest} />
  ) : (
    <Image src={src} alt={alt} width={width} height={height} {...rest} />
  );
}
