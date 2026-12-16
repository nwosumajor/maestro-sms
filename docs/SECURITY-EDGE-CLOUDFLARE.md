# Cloudflare edge protection — settings for app.majorgbn.com

Production sits behind a Cloudflare Tunnel (no ports open on the server), so
Cloudflare is the front door. These settings stop floods, scripted attacks and
known exploit patterns **before** they reach the server. They are also the
interim defence for the Next.js Server Components denial-of-service advisories
accepted in `security/accepted-advisories.json` until the Next 15 upgrade.

Plans differ in how many rules they allow; where a setting needs a paid plan it
says so. Apply them in this order and test sign-in, a payment and a webhook after
each step.

## 1. Never challenge the payment providers (do this FIRST)

Paystack, Stripe and the mobile-money rails call these paths from their own
servers. A browser challenge ("checking your browser") would silently stop every
payment confirmation. The app already verifies each one by signature, so they
need no challenge.

**Security → WAF → Custom rules → Create rule**
- Name: `Allow payment webhooks`
- If: `(starts_with(http.request.uri.path, "/api/webhooks/"))`
- Then: **Skip** → tick *All remaining custom rules*, *Rate limiting rules*,
  *All managed rules*, *Super Bot Fight Mode* (where offered), *Browser Integrity Check*.
- Put it at the TOP of the list.

## 2. Managed rules

**Security → WAF → Managed rules**: deploy the **Cloudflare Managed Ruleset**
(and, on Pro or above, the **OWASP Core Ruleset** at paranoia level 1, action
*Block*). These stop common injection and exploit patterns at the edge.

## 3. Rate limits

**Security → WAF → Rate limiting rules.** Counting is per IP address.

| Rule | If the request matches | Limit | Action |
|---|---|---|---|
| Sign-in | `http.request.uri.path eq "/api/auth/callback/credentials" and http.request.method eq "POST"` | 10 per minute | Block for 10 minutes |
| Public forms | `starts_with(http.request.uri.path, "/api/public/") and http.request.method eq "POST"` | 20 per minute | Block for 10 minutes |
| Payment start | `http.request.uri.path contains "/pay/" and http.request.method eq "POST"` | 20 per minute | Block for 10 minutes |
| Pages (flood) | `not starts_with(http.request.uri.path, "/api/webhooks/") and not starts_with(http.request.uri.path, "/_next/static/")` | 600 per minute | Managed challenge |

If the plan allows only ONE rate-limiting rule, use **Sign-in**. The app keeps
its own sign-in limit (10 per minute per IP) and account lockout behind it; the
edge rule stops the traffic before it costs the server anything.

## 4. Bots

**Security → Bots.** On a paid plan, turn on **Super Bot Fight Mode** with
*Definitely automated → Block* and *Likely automated → Managed challenge*; step 1's
skip rule keeps the payment webhooks out of it.

On the **Free** plan, leave *Bot Fight Mode* **off**: it cannot be skipped for a
path, and it can challenge the payment providers' servers.

## 5. Other settings

- **SSL/TLS → Overview**: *Full (strict)*.
- **SSL/TLS → Edge Certificates**: *Always Use HTTPS* on; *Minimum TLS Version* 1.2;
  *HSTS* on (max-age 6 months, include subdomains) once you are sure every
  subdomain serves HTTPS.
- **Security → Settings**: *Security level* Medium; *Browser Integrity Check* on
  (step 1 skips it for webhooks).
- **Network**: *WebSockets* on — the live games use `/ws/*`.

## 6. After applying, check

1. Sign in and out as a member of staff.
2. Pay a small test invoice and confirm it settles (this proves the webhook still
   arrives — check **Security → Events** for anything blocked on `/api/webhooks/`).
3. Open a live game (WebSocket).
4. Ten quick wrong passwords from one connection should end in a block page from
   Cloudflare, not the app.
