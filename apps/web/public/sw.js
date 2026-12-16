// =============================================================================
// SMS service worker — installable PWA + low-bandwidth static caching
// =============================================================================
// SECURITY / PRIVACY (multi-tenant, minors' PII — defense in depth):
//   - We cache ONLY content-hashed, non-sensitive static assets (JS/CSS/fonts/
//     images). These are immutable and carry no tenant data.
//   - The BFF (/api/*) is NETWORK-ONLY — authenticated/tenant responses are
//     never written to Cache Storage (no student-data remnants on a shared
//     device).
//   - Authenticated navigations are network-first with a STATIC offline page as
//     the fallback — EXCEPT the few pages that must OPEN with no connection
//     (OFFLINE_PAGES: the register, the scan desk, the clock-in kiosk, My
//     attendance, and the sync list). Those keep their LAST rendered copy, under
//     the same rules as the device's offline lists (web lib/offline):
//       * kept at most PAGE_MAX_AGE_MS (12h), so yesterday's copy never opens
//         the next morning;
//       * forgotten on every sign-out (the "forget-offline-pages" message), and
//         when a DIFFERENT person signs in on this device (OfflineProvider);
//       * only a real 200 HTML page is kept — never a redirect to /login.
//     Every other page still never persists rendered student data.
// The low-bandwidth win is the cache-first static layer; content correctness is
// never served from a stale authenticated cache while the network answers.
// =============================================================================

const VERSION = "v2";
const STATIC_CACHE = `sms-static-${VERSION}`;
const PAGES_CACHE = "sms-offline-pages-v1";
const OFFLINE_PAGES = ["/attendance", "/scan", "/kiosk", "/leave", "/sync", "/gradebook", "/timetable", "/classes", "/admin/import"];
// An exam is reached at a path with its sitting's id in it, so these are
// PREFIXES: one kept copy per sitting opened, bounded by the 12h age and wiped
// on sign-out like the rest.
const OFFLINE_PAGE_PREFIXES = ["/cbt/sitting/", "/scholarships/sitting/"];
const isOfflinePage = (path) => OFFLINE_PAGES.includes(path) || OFFLINE_PAGE_PREFIXES.some((p) => path.startsWith(p));
const PAGE_MAX_AGE_MS = 12 * 3600 * 1000;
const PRECACHE = ["/offline.html", "/icon.svg", "/manifest.webmanifest"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(STATIC_CACHE)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== STATIC_CACHE && k !== PAGES_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

function isCacheableStatic(url) {
  return (
    url.pathname.startsWith("/_next/static/") ||
    url.pathname.startsWith("/images/") ||
    url.pathname === "/icon.svg" ||
    url.pathname === "/manifest.webmanifest" ||
    /\.(?:woff2?|css|js|png|jpe?g|svg|webp|ico|gif)$/.test(url.pathname)
  );
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // never touch cross-origin
  if (url.pathname.startsWith("/api/")) return; // SECURITY: tenant data — network only

  if (isCacheableStatic(url)) {
    // Cache-first: content-hashed assets are safe to serve from cache and this
    // is the low-bandwidth / offline-shell win.
    event.respondWith(
      caches.match(req).then((hit) => {
        if (hit) return hit;
        return fetch(req).then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(STATIC_CACHE).then((cache) => cache.put(req, copy));
          }
          return res;
        });
      }),
    );
    return;
  }

  if (req.mode === "navigate") {
    if (isOfflinePage(url.pathname)) {
      event.respondWith(offlineCapablePage(req, url.pathname));
      return;
    }
    // Network-first; on failure fall back to the STATIC offline page (never a
    // cached authenticated page).
    event.respondWith(fetch(req).catch(() => caches.match("/offline.html")));
  }
});

// Network first. A real page is kept (keyed by path alone — one copy per page,
// so the cache is bounded by OFFLINE_PAGES, never by use); with no connection
// the kept copy is served if it is young enough, else the static offline page.
async function offlineCapablePage(req, path) {
  try {
    const res = await fetch(req);
    const type = res.headers.get("content-type") || "";
    if (res.ok && !res.redirected && type.includes("text/html")) {
      const headers = new Headers(res.headers);
      headers.set("x-sms-kept-at", String(Date.now()));
      const body = await res.clone().arrayBuffer();
      const cache = await caches.open(PAGES_CACHE);
      await cache.put(path, new Response(body, { status: 200, headers }));
    }
    return res;
  } catch (e) {
    const cache = await caches.open(PAGES_CACHE);
    const kept = await cache.match(path);
    const at = kept ? Number(kept.headers.get("x-sms-kept-at") || 0) : 0;
    if (kept && Date.now() - at < PAGE_MAX_AGE_MS) return kept;
    if (kept) await cache.delete(path);
    return caches.match("/offline.html");
  }
}

// Moving between pages inside the app is not a navigation, so a page opened
// that way never passes through the handler above. The app asks for it to be
// kept instead ("keep-offline-page"); refreshed at most hourly per page.
const KEEP_REFRESH_MS = 3600 * 1000;
async function keepPage(path) {
  if (!isOfflinePage(path)) return;
  const cache = await caches.open(PAGES_CACHE);
  const kept = await cache.match(path);
  const at = kept ? Number(kept.headers.get("x-sms-kept-at") || 0) : 0;
  if (kept && Date.now() - at < KEEP_REFRESH_MS) return;
  try {
    const res = await fetch(path, { credentials: "same-origin", redirect: "follow" });
    const type = res.headers.get("content-type") || "";
    if (!res.ok || res.redirected || !type.includes("text/html")) return;
    const headers = new Headers(res.headers);
    headers.set("x-sms-kept-at", String(Date.now()));
    await cache.put(path, new Response(await res.arrayBuffer(), { status: 200, headers }));
  } catch (e) {
    /* offline — keep what there is */
  }
}

self.addEventListener("message", (event) => {
  const t = event.data && event.data.type;
  if (t === "forget-offline-pages") event.waitUntil(caches.delete(PAGES_CACHE));
  if (t === "keep-offline-page" && typeof event.data.path === "string") event.waitUntil(keepPage(event.data.path));
});
