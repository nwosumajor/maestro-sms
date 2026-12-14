// =============================================================================
// A school's logo at an address that does not expire — for EMAIL
// =============================================================================
// Logos live in private storage behind signed URLs that last minutes. A page
// asks for a fresh one on every render; an email cannot — it is opened hours
// or days after it was sent, and every signed URL baked into it would be dead.
// So the branded email points HERE, and this redirects to a freshly signed URL
// at the moment the image is actually fetched.
//
// It reads the same public branding the school's login page reads, so the same
// rules hold: only an ACTIVE, non-platform school, and no logo once the
// subscription has lapsed past grace. Anything else gets the platform mark —
// never an error, because a broken image in a parent's inbox reads as spam.
// =============================================================================

import { NextRequest, NextResponse } from "next/server";
import { apiBaseUrl } from "@/lib/env";

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

export async function GET(_req: NextRequest, ctx: { params: { slug: string } }) {
  const slug = ctx.params.slug;
  let target: string | null = null;
  if (SLUG.test(slug)) {
    try {
      const res = await fetch(`${apiBaseUrl()}/public/schools/${slug}/branding`, { cache: "no-store" });
      if (res.ok) {
        const b = (await res.json()) as { logoUrl?: string | null };
        target = b.logoUrl ?? null;
      }
    } catch {
      target = null;
    }
  }
  // // GOTCHA: NOT `new URL(path, req.nextUrl.origin)`. Behind the proxy the
  // // request's origin is the CONTAINER's (it was https://0.0.0.0:3000 in
  // // production), so the fallback pointed every inbox at an address nobody can
  // // reach. A storage URL is already absolute; anything else stays RELATIVE,
  // // which a browser and a mail client's image proxy resolve against the
  // // public host they actually asked.
  const location = target && /^https?:\/\//.test(target) ? target : target ?? "/images/platform-mark.png";
  // Short cache: long enough that a mail client's image proxy does not ask the
  // API for every open, shorter than the signed URL it is pointing at.
  return new NextResponse(null, {
    status: 302,
    headers: { Location: location, "Cache-Control": "public, max-age=300" },
  });
}
