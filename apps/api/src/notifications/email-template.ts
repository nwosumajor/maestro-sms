// =============================================================================
// The branded email — ONE template for everything the platform sends
// =============================================================================
// Every email used to be plain text: no school name above it, no logo, no
// colour, a raw URL in the middle of a paragraph. Parents could not tell a
// school's message from anybody else's, which also makes a genuine one look
// like phishing.
//
// Rendered here, once, for both kinds of send: a NOTIFICATION (a school's
// message to one of its members — branded as that school) and a DIRECT send
// (an invite, a password reset, an onboarding reply — branded as the
// platform). The plain text is always sent alongside, for clients that show
// only text and for spam filters, which distrust HTML-only mail.
//
// Written for email clients, not browsers: tables and inline styles only
// (Outlook ignores most CSS), a 600px column, no web fonts, no scripts, no
// background images, a logo as an ordinary <img> with alt text (many clients
// block images until asked, so the school NAME is always printed as text too).
//
// SECURITY: the title and body are school-written text and are ESCAPED; the
// only markup that reaches the HTML is what this file writes. Links are
// recognised in the text and must be http(s) — never javascript: or data:.
// =============================================================================

import { hslToHex, PLATFORM_BRAND, READABLE_CONTRAST, readability, readableVariant, type Hsl } from "@sms/types";
import { publicWebUrl } from "../common/public-url";

export interface EmailBrand {
  /** Printed in the header — the school's name, or the platform's. */
  name: string;
  /** Absolute https URL of a PNG/JPEG, or null for a text-only header. */
  logoUrl: string | null;
  /** Header colour. Made readable under white text before use. */
  colour: Hsl;
  /** "Sent by X via MAESTRO-SMS" when a school sends; null for the platform. */
  viaPlatform: boolean;
}

export interface EmailAction {
  label: string;
  url: string;
}

export interface RenderedEmail {
  html: string;
  text: string;
}

export const PLATFORM_NAME = "MAESTRO-SMS";

/** The platform's own brand: invites, resets, onboarding replies, and the
 *  fallback whenever a school's brand cannot be found. */
export function platformEmailBrand(): EmailBrand {
  return { name: PLATFORM_NAME, logoUrl: `${publicWebUrl()}/images/platform-mark.png`, colour: PLATFORM_BRAND, viaPlatform: false };
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** Only http(s) survives as a link target. */
export function safeHttpUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

/** A header colour white text can be read on (the same rule as the branding screen). */
export function headerColour(c: Hsl): string {
  const ok = readability(c).light >= READABLE_CONTRAST ? c : readableVariant(c) ?? c;
  return hslToHex(ok);
}

const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"')\]]+[^\s<>"')\].,;:!?]/g;

/** Escape a line of text and turn the http(s) URLs in it into links. */
function linkify(line: string, colour: string): string {
  let out = "";
  let last = 0;
  for (const m of line.matchAll(URL_IN_TEXT)) {
    const at = m.index ?? 0;
    out += escapeHtml(line.slice(last, at));
    const url = safeHttpUrl(m[0]);
    out += url
      ? `<a href="${escapeHtml(url)}" style="color:${colour};text-decoration:underline;word-break:break-all;">${escapeHtml(m[0])}</a>`
      : escapeHtml(m[0]);
    last = at + m[0].length;
  }
  return out + escapeHtml(line.slice(last));
}

/** Blank lines separate paragraphs; single newlines are line breaks. */
function paragraphs(body: string, colour: string): string {
  return body
    .replace(/\r\n/g, "\n")
    .trim()
    .split(/\n\s*\n/)
    .map(
      (p) =>
        `<p style="margin:0 0 16px 0;font-size:15px;line-height:1.6;color:#1f2933;">${p
          .split("\n")
          .map((l) => linkify(l, colour))
          .join("<br>")}</p>`,
    )
    .join("");
}

export function renderEmail(input: {
  subject: string;
  body: string;
  brand: EmailBrand;
  action?: EmailAction | null;
  /** One line under the message, e.g. how to change which emails you get. */
  footerNote?: string | null;
}): RenderedEmail {
  const { subject, body, brand } = input;
  const colour = headerColour(brand.colour);
  const action = input.action && safeHttpUrl(input.action.url) ? { ...input.action, url: safeHttpUrl(input.action.url)! } : null;
  const logo = brand.logoUrl ? safeHttpUrl(brand.logoUrl) : null;
  const sender = brand.viaPlatform ? `Sent by ${brand.name} via ${PLATFORM_NAME}` : `Sent by ${PLATFORM_NAME}`;

  const header = `
<tr><td style="background:${colour};padding:20px 28px;">
  <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
    ${logo ? `<td style="padding-right:14px;vertical-align:middle;"><img src="${escapeHtml(logo)}" width="48" height="48" alt="${escapeHtml(brand.name)} logo" style="display:block;width:48px;height:48px;border-radius:8px;background:#ffffff;border:0;"></td>` : ""}
    <td style="vertical-align:middle;font-size:18px;font-weight:bold;color:#ffffff;font-family:Arial,Helvetica,sans-serif;">${escapeHtml(brand.name)}</td>
  </tr></table>
</td></tr>`;

  const button = action
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 4px 0;"><tr>
  <td style="background:${colour};border-radius:6px;">
    <a href="${escapeHtml(action.url)}" style="display:inline-block;padding:12px 22px;font-size:15px;font-weight:bold;color:#ffffff;text-decoration:none;font-family:Arial,Helvetica,sans-serif;">${escapeHtml(action.label)}</a>
  </td></tr></table>`
    : "";

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:#f3f5f7;">
<span style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(body.replace(/\s+/g, " ").slice(0, 120))}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f3f5f7;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:10px;overflow:hidden;border:1px solid #e3e8ee;font-family:Arial,Helvetica,sans-serif;">
${header}
<tr><td style="padding:28px 28px 12px 28px;">
  <h1 style="margin:0 0 16px 0;font-size:20px;line-height:1.35;color:#111827;font-family:Arial,Helvetica,sans-serif;">${escapeHtml(subject)}</h1>
  ${paragraphs(body, colour)}
  ${button}
</td></tr>
<tr><td style="padding:16px 28px 24px 28px;border-top:1px solid #eef1f4;font-size:12px;line-height:1.5;color:#6b7280;">
  ${escapeHtml(sender)}.${input.footerNote ? `<br>${linkify(input.footerNote, colour)}` : ""}
</td></tr>
</table>
</td></tr></table>
</body></html>`;

  const text = [
    brand.name,
    "",
    subject,
    "",
    body.trim(),
    ...(action ? ["", `${action.label}: ${action.url}`] : []),
    "",
    "—",
    `${sender}.`,
    ...(input.footerNote ? [input.footerNote] : []),
  ].join("\n");

  return { html, text };
}

/** A colour from stored HSL integers, or the fallback when any part is unset. */
export function brandColourOf(h: number | null | undefined, s: number | null | undefined, l: number | null | undefined, fallback: Hsl): Hsl {
  return h == null || s == null || l == null ? fallback : { h, s, l };
}

