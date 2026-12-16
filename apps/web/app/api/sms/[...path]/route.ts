// =============================================================================
// BFF proxy: browser → NestJS API, with auth injected server-side
// =============================================================================
// The browser posts integrity signals / autosave / submit to THIS same-origin
// route; we attach a freshly-minted Bearer (from the session) and forward to the
// API. This keeps AUTH_SECRET on the server and means the browser never holds a
// verifiable API token. The API still enforces permission + tenant + RLS.
// =============================================================================

import { NextRequest, NextResponse } from "next/server";
import { forwardedFor } from "@/lib/forwarded";
import { bearerForSession } from "@/lib/apiToken";
import { apiBaseUrl } from "@/lib/env";

async function proxy(req: NextRequest, ctx: { params: { path: string[] } }) {
  const token = await bearerForSession();
  if (!token) return new NextResponse("Unauthorized", { status: 401 });

  const target = `${apiBaseUrl()}/${ctx.params.path.join("/")}${req.nextUrl.search}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    // The client's address — the API's per-tenant and per-IP limits are both
    // meaningless when every request appears to come from this web task.
    ...forwardedFor(req),
  };
  // Forward a step-up re-auth token for sensitive routes (the API verifies it).
  const stepup = req.headers.get("x-stepup");
  if (stepup) headers["x-stepup"] = stepup;
  // A retried mutation names itself so the API can answer it ONCE (stage 4:
  // a payment checkout is never opened twice for one click).
  const idem = req.headers.get("idempotency-key");
  if (idem) {
    headers["Idempotency-Key"] = idem;
    // Only beside a key (i.e. from the offline queue): when the work was done
    // and what its owner saw, for the admin offline-sync report. The API
    // validates both and never decides anything on them.
    for (const h of ["x-offline-recorded-at", "x-offline-label"]) {
      const v = req.headers.get(h);
      if (v) headers[h] = v;
    }
  }
  let body: BodyInit | undefined;
  if (req.method !== "GET" && req.method !== "HEAD") {
    // Pass the ORIGINAL content type through and forward RAW BYTES, matching the
    // public proxy beside this one.
    //
    // This used to hard-code `application/json` and re-encode the body as text.
    // Nothing authenticated sends multipart today — document uploads go straight
    // to storage on a presigned URL — so it was not a live fault. It was a trap:
    // the first authenticated file upload would arrive at the API as JSON-
    // labelled text with the multipart boundary lost, and would fail in a way
    // that looks like a broken endpoint rather than a broken proxy. The public
    // proxy already hit exactly that and was fixed; this one was left behind.
    headers["Content-Type"] = req.headers.get("content-type") ?? "application/json";
    body = Buffer.from(await req.arrayBuffer());
  }

  const res = await fetch(target, { method: req.method, headers, body });
  const ct = res.headers.get("content-type") ?? "application/json";

  // CONTENT-DISPOSITION IS FORWARDED WHATEVER THE TYPE.
  //
  // It used to be attached only on the binary branch, and that one omission was
  // a stored-XSS hole: the document endpoint replays the content type given at
  // upload, so a file declared `text/html` came back down the TEXT branch and
  // arrived at the browser as text/html with the API's `attachment` stripped
  // off — rendered, not downloaded, on this origin, with the reader's session.
  // Demonstrated end to end before this fix: the API answered `text/html` +
  // `Content-Disposition: attachment`, and the browser received `text/html`
  // and no disposition at all. There is no CSP to fall back on.
  //
  // It also silently broke every CSV export — text/csv took the same branch, so
  // the journal, payroll and library exports opened in a tab instead of saving
  // under their own filename.
  const out: Record<string, string> = { "Content-Type": ct };
  const cd = res.headers.get("content-disposition");
  if (cd) out["Content-Disposition"] = cd;
  // The API sets this too; repeated here because this is the response the
  // browser actually sees, and a proxy that rebuilds headers owns them.
  out["X-Content-Type-Options"] = "nosniff";
  // AND THE ONE HEADER A REFUSED CLIENT NEEDS. The API computes exactly when a
  // rate-limit window reopens and sets `Retry-After`; this proxy rebuilt the
  // header set without it, so every client behind the BFF had to GUESS. The
  // exam room is where that costs something — a candidate's answer refused by
  // the per-school limiter is retried against a window that can be a minute
  // away — and it is the same defect as the dropped `Content-Disposition` this
  // file already carries. The budget headers ride along so a client can pace
  // itself BEFORE it is refused.
  // THE REPORT-CARD FILING FLAG travels for the same reason. A card generated
  // while any of the term's marks are unpublished is NOT filed to the family's
  // vault — otherwise printing early would put an unapproved mark in front of
  // them — and the caller has to be able to tell that from a card that was
  // filed. Dropped here, the download looks identical either way, which is
  // exactly the silent-success shape the API went to trouble to avoid.
  for (const h of [
    "retry-after",
    "x-ratelimit-limit",
    "x-ratelimit-remaining",
    "x-report-card-filed",
    "x-report-card-unpublished-marks",
  ]) {
    const v = res.headers.get(h);
    if (v) out[h] = v;
  }
  // NOTHING PROXIED FROM THE API IS A PAGE. Data and downloads have no reason
  // to run script, load an image or be framed, so this response is sandboxed
  // into an opaque origin with everything denied. It is the backstop for the
  // hole above: even served as text/html with the disposition somehow lost
  // again, the document cannot execute or reach anything of ours. The app's own
  // pages are not served from here and are unaffected.
  out["Content-Security-Policy"] = "default-src 'none'; sandbox";
  // AND THIS RESPONSE IS NOT SOMEBODY ELSE'S CACHE ENTRY.
  //
  // Same reasoning as the nosniff line above, and the same reason it is
  // repeated here: the API sets it too, but this proxy REBUILDS the header set
  // from scratch, so whatever it does not name does not reach the browser.
  // Everything through here is one tenant's data, fetched with that user's
  // bearer token, and it went out with no `Cache-Control` and a `Vary` that
  // named only Next's RSC headers. A 200 GET with no freshness information is
  // heuristically cacheable by a shared cache; a school's own network proxy
  // keyed on the URL alone would serve one teacher's `/students` to the next.
  // Nearer to hand: the browser's disk cache and back-button after sign-out, on
  // the shared scan desk and attendance kiosk this product ships.
  out["Cache-Control"] = "private, no-store";
  out["Vary"] = "Cookie";

  // Text/JSON pass through as text; binary (e.g. report-card PDFs) as bytes.
  if (ct.includes("json") || ct.includes("text") || ct.includes("html")) {
    return new NextResponse(await res.text(), { status: res.status, headers: out });
  }
  return new NextResponse(await res.arrayBuffer(), { status: res.status, headers: out });
}

// Forward every method the API exposes (SIS uses PUT/PATCH/DELETE); the proxy
// body handling already covers all non-GET verbs generically.
export {
  proxy as GET,
  proxy as POST,
  proxy as PUT,
  proxy as PATCH,
  proxy as DELETE,
};
