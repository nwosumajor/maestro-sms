// =============================================================================
// Checkout seal — proof that a gateway charge's METADATA was written by US
// =============================================================================
// A Paystack webhook's HMAC proves the GATEWAY sent the event. It proves nothing
// about the event's `metadata`: Paystack's PUBLIC key opens a checkout (Popup /
// Inline) from any browser with any metadata at all. So a NGN 100 charge could
// declare `{kind:"invoice", invoiceId:<anyone's>, schoolId:<any school>,
// invoiceAmountMinor: 5000000}` and the webhook credited fifty thousand naira —
// security finding F3, Claude Security scan 2026-10-14 (HIGH).
//
// So every checkout WE initialise carries a `seal`: an HMAC, under a key only
// the server holds, over the facts the settlement will act on — the reference
// (which the gateway makes unique), what is credited, what is charged, in what
// currency, for which school and record. A charge whose seal does not verify
// against the SIGNED event's own reference/amount/currency is not ours and
// posts nothing. Replaying a real seal gains nothing: it is bound to its own
// reference and amount.
//
// The key is derived (HKDF) from AUTH_SECRET with its own label, so it is never
// the same bytes as any token signature, and verification honours the
// AUTH_SECRET_PREVIOUS rotation window like every other token family.
// =============================================================================

import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { signingSecret, verifyingSecrets } from "../auth/secrets";

const VERSION = "v1";
const LABEL = "sms-checkout-seal-v1";

export type SealFields = Record<string, string | number | null | undefined>;

function keyFrom(secret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.alloc(0), LABEL, 32));
}

/** Canonical bytes: keys sorted, one `key=value` per line, absent = empty. */
function canonical(fields: SealFields): string {
  return Object.keys(fields)
    .sort()
    .map((k) => `${k}=${fields[k] === null || fields[k] === undefined ? "" : String(fields[k])}`)
    .join("\n");
}

function mac(secret: string, fields: SealFields): string {
  return createHmac("sha256", keyFrom(secret)).update(canonical(fields)).digest("base64url");
}

/** Seal the facts of a checkout we are about to open. Throws when auth is unconfigured. */
export function sealCheckout(fields: SealFields): string {
  return `${VERSION}.${mac(signingSecret(), fields)}`;
}

/** Does `seal` vouch for exactly these facts? Constant-time; any malformed seal is false. */
export function checkoutSealValid(seal: unknown, fields: SealFields): boolean {
  if (typeof seal !== "string" || !seal.startsWith(`${VERSION}.`)) return false;
  const given = Buffer.from(seal.slice(VERSION.length + 1), "utf8");
  for (const secret of verifyingSecrets()) {
    const want = Buffer.from(mac(secret, fields), "utf8");
    // timingSafeEqual THROWS on a length mismatch — guard it, or a short seal
    // is a 500 rather than a refusal (the webhook-signature lesson).
    if (given.length === want.length && timingSafeEqual(given, want)) return true;
  }
  return false;
}

/** The fields an INVOICE checkout seals. One definition for init and every verifier. */
export function invoiceSealFields(f: {
  reference: string;
  invoiceId: string;
  schoolId: string;
  payerId: string | null | undefined;
  invoiceAmountMinor: number;
  platformFeeMinor: number;
  chargedMinor: number;
  currency: string;
}): SealFields {
  return {
    kind: "invoice",
    reference: f.reference,
    invoiceId: f.invoiceId,
    schoolId: f.schoolId,
    payerId: f.payerId ?? "",
    invoiceAmountMinor: f.invoiceAmountMinor,
    platformFeeMinor: f.platformFeeMinor,
    chargedMinor: f.chargedMinor,
    currency: f.currency.toUpperCase(),
  };
}

/** The fields an ADMISSION-FORM checkout seals. */
export function admissionFormSealFields(f: {
  reference: string;
  applicationId: string;
  schoolId: string;
  chargedMinor: number;
  currency: string;
}): SealFields {
  return {
    kind: "admission_form",
    reference: f.reference,
    applicationId: f.applicationId,
    schoolId: f.schoolId,
    chargedMinor: f.chargedMinor,
    currency: f.currency.toUpperCase(),
  };
}

/**
 * Verify an invoice charge as the gateway REPORTED it: the reference, amount and
 * currency come from the signed event or the gateway's own verify/listing —
 * never from metadata — and everything else from the metadata the seal covers.
 * Returns the trusted facts, or null if the charge is not one we opened.
 */
export function verifiedInvoiceCharge(
  meta: Record<string, unknown> | null | undefined,
  charge: { reference: string | null | undefined; amountMinor: number; currency: string | null | undefined },
): { invoiceId: string; schoolId: string; payerId?: string; invoiceAmountMinor: number; platformFeeMinor: number } | null {
  if (!meta || meta.kind !== "invoice" || !charge.reference) return null;
  const invoiceId = typeof meta.invoiceId === "string" ? meta.invoiceId : null;
  const schoolId = typeof meta.schoolId === "string" ? meta.schoolId : null;
  if (!invoiceId || !schoolId) return null;
  const payerId = typeof meta.payerId === "string" && meta.payerId ? meta.payerId : undefined;
  const invoiceAmountMinor = Number(meta.invoiceAmountMinor);
  const platformFeeMinor = Number(meta.platformFeeMinor ?? 0);
  const ok = checkoutSealValid(
    meta.seal,
    invoiceSealFields({
      reference: charge.reference,
      invoiceId,
      schoolId,
      payerId,
      invoiceAmountMinor,
      platformFeeMinor,
      chargedMinor: charge.amountMinor,
      currency: charge.currency ?? "",
    }),
  );
  return ok ? { invoiceId, schoolId, payerId, invoiceAmountMinor, platformFeeMinor } : null;
}
