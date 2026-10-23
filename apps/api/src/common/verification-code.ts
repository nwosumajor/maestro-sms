// =============================================================================
// Public verification codes — ONE definition for every document a stranger can
// check (the report-card attestation, the receipt).
// =============================================================================
// Written once for the report card and needed again for the receipt; a second
// copy is the shape this repo keeps finding a defect in, so it moved here.
// =============================================================================
import { randomBytes } from "node:crypto";

/** Crockford-style base32 without I, L, O or U, so a code read off a printed
 *  page and typed by hand cannot be confused with 1, 0 or a rude word. */
export const VERIFICATION_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Stored length. 12 characters ~= 60 bits: unguessable at any rate a public
 *  endpoint allows, and short enough to type off a page in three groups of four. */
export const VERIFICATION_CODE_LENGTH = 12;

export function generateVerificationCode(): string {
  const bytes = randomBytes(VERIFICATION_CODE_LENGTH);
  let out = "";
  for (let i = 0; i < VERIFICATION_CODE_LENGTH; i += 1) out += VERIFICATION_ALPHABET[bytes[i] % VERIFICATION_ALPHABET.length];
  return out;
}

/** Grouped for a human reading it aloud or typing it; the stored code is bare. */
export function formatVerificationCode(code: string): string {
  return code.replace(/(.{4})(?=.)/g, "$1-");
}

/** What a person typed or a QR carried, reduced to the stored form. */
export function normaliseVerificationCode(input: string): string {
  return input.toUpperCase().replace(/[^0-9A-Z]/g, "");
}
