// The ONE list of widths static images are pre-built at, read by three
// readers that must agree: the build script (what exists on disk), next.config
// (what widths <Image> puts in a srcset) and the loader (which file a width
// maps to). Plain .mjs so next.config.mjs and the build script can import it.

/** Photos: a 176px marquee tile at 2x, a phone, a laptop column, a full-bleed desktop. */
export const PHOTO_WIDTHS = /** @type {const} */ ([384, 640, 1080, 1920]);

/** Marks shown at 32–44 CSS px: 64 covers 1x, 128 covers 2x and 3x. */
export const MARK_WIDTHS = /** @type {const} */ ([64, 128]);

/** Source files encoded as marks (alpha kept, small widths) rather than photos. */
export const MARKS = /** @type {const} */ (["platform-mark.png"]);

/** Sources live here (and are still served, for OG tags and emails)... */
export const SOURCE_DIR_PUBLIC = "images";
/** ...and the pre-built variants here. Hashed names — safe to cache as immutable. */
export const OUT_DIR_PUBLIC = "_img";
