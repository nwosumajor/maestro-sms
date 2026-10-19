// =============================================================================
// The visible text of a PDFKit document, one line per positioned run
// =============================================================================
// Moved here from fee-ops.e2e-spec (where it read receipts) when the receipt
// suite needed the same thing: a fifth hand-rolled copy of a PDF text reader
// is the shape this repo keeps finding a defect in. Report cards, letters and
// certificates still carry their own — a different technique (runs glued
// across a whole stream) that their assertions are written against.
// =============================================================================
import { inflateSync } from "node:zlib";

/**
 * The text a payer actually sees.
 *
 * pdfkit FLATE-compresses its content streams and writes text as HEX runs, so
 * the bytes have to be inflated and the runs glued back together. Same
 * technique as `reportcard-pdf.spec.ts`, and the CP1252 mapping matters: an em
 * dash is 0x97 there, which latin1 treats as a control character — read
 * without the mapping it silently disappears and reads as a double space. It
 * cost me one false finding before I checked the byte.
 */
export function pdfLines(pdf: Buffer): string {
  const out: string[] = [];
  let i = 0;
  for (;;) {
    const st = pdf.indexOf("\nstream", i);
    if (st === -1) break;
    let from = st + 7;
    while (pdf[from] === 0x0d || pdf[from] === 0x0a) from += 1;
    const e = pdf.indexOf("endstream", from);
    if (e === -1) break;
    i = e + 9;
    let raw: string;
    try {
      raw = inflateSync(pdf.subarray(from, e)).toString("latin1");
    } catch {
      continue;
    }
    for (const chunk of raw.split(/\bTm\b/)) {
      const line = [...chunk.matchAll(/<([0-9A-Fa-f]+)>/g)]
        .map((m) => Buffer.from(m[1], "hex").toString("latin1"))
        .join("");
      if (line.trim()) out.push(line.trim());
    }
  }
  return out.join("\n");
}