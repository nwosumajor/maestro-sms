/**
 * What a stored file may be served AS.
 *
 * The vault records the content type given at upload and nothing validates it,
 * so it is attacker-chosen text. Echoing it back turns a document into whatever
 * the uploader says it is — and `text/html` returned from our own origin is a
 * script running with the reader's session. The download sets
 * `Content-Disposition: attachment`, which is the correct control and was in
 * place; it stopped protecting anything the moment one proxy branch rebuilt the
 * headers without it. A control that only works while every hop preserves it is
 * not a control, so the type itself is narrowed here as well.
 *
 * The allowlist is of INERT types — things a browser cannot execute. Anything
 * else, including `text/html`, `image/svg+xml` (scriptable) and anything
 * unrecognised, is served as a byte stream. Nothing is rejected and no existing
 * document breaks: a file still downloads, it just cannot claim to be code.
 */

import { foldToLatin1 } from "@sms/types";
const INERT_TYPES = new Set([
  "application/pdf",
  // A class recording, served ONLY through its own signed inline op. Without it
  // here, `safeDownloadType` degrades the inline response to octet-stream and
  // the browser downloads the lecture instead of playing it — the exact
  // opposite of the intent.
  "video/mp4",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/tiff",
  "text/plain",
  "text/csv",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/zip",
]);

export const DEFAULT_DOWNLOAD_TYPE = "application/octet-stream";

/** The Content-Type a stored file may be served with. */
export function safeDownloadType(stored?: string | null): string {
  // Parameters are dropped: `text/html; charset=utf-8` must not slip past a
  // set-membership test, and a download has no use for a charset.
  const base = (stored ?? "").split(";")[0].trim().toLowerCase();
  return INERT_TYPES.has(base) ? base : DEFAULT_DOWNLOAD_TYPE;
}

/**
 * A filename safe to put in a header.
 *
 * The title is user-supplied. Quotes were already stripped; a control character
 * matters too, because Node THROWS on an invalid header value — so a document
 * titled with a newline would have made its own download a 500 rather than a
 * download.
 *
 * // GOTCHA: SO DOES ANY NON-LATIN-1 CHARACTER, and that is not an edge case in
 * this market. A `Content-Disposition` filename is built from a pupil's name for
 * their report card, and Yoruba and Igbo names use letters outside Latin-1 —
 * `ọ` U+1ECD, `Ṣ` U+1E62, `Ị` U+1ECA. Measured live: renaming a pupil to
 * "Ṣadé Adéọlá Ọbi" and generating their report card returned **HTTP 500,
 * "Invalid character in header content"**. Not a mangled document — no document
 * at all, for a child whose name is ordinary where this platform is sold.
 *
 * `foldToLatin1` is the shared rule — the SAME one the PDF body uses, because a
 * header and a WinAnsi PDF can carry exactly the same characters. Two copies of
 * one rule would be right once.
 */
export function safeFilename(title: string): string {
  const cleaned = foldToLatin1(title)
    // eslint-disable-next-line no-control-regex -- reason: stripping control characters is the point
    .replace(/[\u0000-\u001f\u007f"\\]/g, "")
    .trim();
  return cleaned.slice(0, 150) || "download";
}

const EXTENSION_OF: Record<string, string> = {
  "application/pdf": "pdf",
  "video/mp4": "mp4",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
  "text/plain": "txt",
  "text/csv": "csv",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/zip": "zip",
  [DEFAULT_DOWNLOAD_TYPE]: "bin",
};

/**
 * The download filename: the stored NAME with the extension of the type the
 * file is SERVED as (finding F73).
 *
 * The name is the uploader's — for a public admission upload, a member of the
 * public's — and the extension is what a reader's machine acts on. A file whose
 * first bytes passed as a PDF could be offered as `results.pdf.exe`, and the
 * workstation opening it is one that reaches minors' records. So whatever the
 * name ends in is dropped and the extension is DERIVED from the served type,
 * which for an upload is the SNIFFED one. A type with no safe reading becomes
 * `.bin`, which no operating system runs on a double-click.
 */
export function downloadFilename(name: string, storedType?: string | null): string {
  const ext = EXTENSION_OF[safeDownloadType(storedType)] ?? "bin";
  const base = safeFilename(name).replace(/(\.[A-Za-z0-9]{1,10})+$/, "").trim() || "download";
  return `${base.slice(0, 140)}.${ext}`;
}
