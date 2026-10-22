// =============================================================================
// Save a fetched file to the user's disk — ONE way, written once
// =============================================================================
// Thirteen components each wrote the same five lines: object URL, a DETACHED
// <a>, `a.click()`, then `URL.revokeObjectURL(url)` on the very next line.
// Chrome forgives it. Firefox and Safari can begin reading the blob only after
// the click handler returns, by which time the URL is already revoked — the
// download is cancelled or saved empty, and nothing on the page says so. And a
// detached anchor is not clicked at all by some older engines.
//
// So the link is attached to the document for the click, removed after it, and
// the URL is revoked only after the browser has certainly taken the bytes.
// =============================================================================

/** How long the object URL outlives the click. Generous: it costs a little memory, briefly. */
export const REVOKE_AFTER_MS = 60_000;

export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
}
