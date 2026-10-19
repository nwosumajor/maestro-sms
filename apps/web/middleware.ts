// Two jobs, and they cover different ground — which is the whole reason this
// file is shaped the way it is.
//
// 1. AUTH. Protect the signed-in app: no session -> /login, an expired password
//    or a mandated-but-unenrolled 2FA -> held on the relevant page. This applies
//    to EVERYTHING except the public allowlist below — see `isPublic`, and the
//    eight sections that were silently outside the old protect-list.
//
// 2. CSP. Give every PAGE a per-request nonce so `script-src` can be real. This
//    has to cover the PUBLIC pages too — the login form, the marketing home,
//    /apply and /onboard are the unauthenticated surface, and they are exactly
//    what the old matcher did not include.
//
// So the matcher now runs on nearly everything, and the auth rules are applied
// by an explicit prefix test rather than by which routes the matcher happens to
// cover. The prefix list below is the old matcher, unchanged, moved into code:
// widening the matcher without this would have redirected every visitor to
// /login, and narrowing it by accident would have let somebody into the app.
import { NextResponse } from "next/server";
import { isSafeRedirect } from "@/lib/safe-redirect";
import { needsSession } from "@/lib/public-routes";
import { auth } from "@/lib/auth";
import { policy } from "@/lib/content-security-policy";

/** The signed-in app. Everything not listed here is public by design. */
// The public allowlist and the default-deny rule live in `lib/public-routes`,
// so a test can drive the REAL function rather than a copy of its logic.
const isProtected = needsSession;



export const middleware = auth((req) => {
  const { pathname } = req.nextUrl;

  if (isProtected(pathname)) {
    if (!req.auth?.user) {
      const url = new URL("/login", req.nextUrl);
      // Carry the interrupted destination so re-authentication returns the user
      // to where they were (relative path only — LoginForm re-validates it).
      const next = pathname + req.nextUrl.search;
      // One shared rule (`lib/safe-redirect`), not a prefix test written here.
      // The hand-rolled pair this replaces let `/\evil.com` through, which a
      // browser normalises to `//evil.com` and resolves off-site.
      if (isSafeRedirect(next)) url.searchParams.set("next", next);
      return NextResponse.redirect(url);
    }
    // 30-day reset: the password has expired — hold the user on the change page until
    // they set a new one (checked before MFA so it always takes precedence).
    if (req.auth.user.passwordExpired && pathname !== "/account/password") {
      return NextResponse.redirect(new URL("/account/password?expired=1", req.nextUrl));
    }
    // super_admin mandated MFA but the user hasn't enrolled — hold them on /account.
    if (req.auth.user.mfaEnrollRequired && !pathname.startsWith("/account")) {
      return NextResponse.redirect(new URL("/account?enroll2fa=1", req.nextUrl));
    }
  }

  // The nonce has to reach Next, and it reads it from the REQUEST's CSP header —
  // which is why the policy is set on both the request and the response rather
  // than only on the way out.
  const nonce = btoa(crypto.randomUUID());
  const csp = policy(nonce);
  const headers = new Headers(req.headers);
  headers.set("x-nonce", nonce);
  headers.set("Content-Security-Policy", csp);
  const res = NextResponse.next({ request: { headers } });
  res.headers.set("Content-Security-Policy", csp);
  return res;
});

export const config = {
  matcher: [
    // Everything except Next's own static output, image optimiser, metadata
    // files and the API routes. The API is excluded deliberately: the two
    // proxies under /api set their own, far stricter policy (a sandboxed opaque
    // origin), and Auth.js owns /api/auth — neither wants this page policy or
    // this file's redirects.
    //
    // `_img/` (pre-built images) is excluded like `images/`: run here, Auth.js
    // stamps a CSRF cookie on the response, and a response carrying Set-Cookie
    // must never be what CloudFront caches for everybody.
    "/((?!api|_next/static|_next/image|favicon.ico|manifest.webmanifest|sw.js|robots.txt|sitemap.xml|images/|_img/).*)",
  ],
};
