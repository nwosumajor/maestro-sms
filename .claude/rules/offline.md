---
paths:
  - "apps/web/lib/offline/**"
  - "apps/web/components/offline/**"
  - "apps/web/public/sw.js"
  - "apps/api/src/common/idempotency.interceptor.ts"
  - "apps/api/src/common/occurred-at.ts"
  - "apps/web/components/scan/**"
  - "apps/web/components/attendance/**"
  - "apps/web/components/hr/**"
---

# Offline work

Part of the project contract (CLAUDE.md), split out by topic. It loads when you work on the paths above; the root CLAUDE.md always applies as well.

A device that loses its connection keeps recording, and sends when it returns
(`apps/web/lib/offline/*`, `components/offline/*`, `/sync`). The rules a change
is taken against:
- **SENT TWICE, ACTED ON ONCE.** Every offline-capable write carries an
  `Idempotency-Key`; `IdempotencyInterceptor` (`common/idempotency.interceptor.ts`,
  `offline_submission`, rls/135) claims it per PERSON, replays the FIRST outcome
  (a 4xx refusal included — so a wrong kiosk code is not counted toward the
  lock-out again on each resend), and RELEASES it on a 5xx/408/429. Its own
  "still running" is the ONE 409 a device retries, marked
  `code: IDEMPOTENCY_IN_PROGRESS`. Rows go after 30 days (retention sweep).
  Applied to: the class register, `POST /members/scan/:code`, clock-in/out.
  **Only the OUTBOX sends a key** (gate: `work-recorded-offline-is-sent-once-in-order`):
  a key on every ONLINE save was a stored row per register/scan/clock-in —
  ~68M rows kept at 5,000 schools. An online repeat is harmless on its own: an
  unchanged register notifies nobody (only CHANGED marks alert), clock-in is
  once a day, and a scan always states `occurredAt`, so the server ANSWERS an
  identical scan it already has (member, desk, purpose, instant — an equality
  seek on `(schoolId, createdAt)`, never a pupil's whole history). `offline`
  in the audit means a real delay (> 2 min), not merely a stated moment.
- **DECIDED AT THE MOMENT IT HAPPENED.** Scans and clock-ins take `occurredAt`
  (`common/occurred-at.ts`): no more than 5 min in the future, no older than
  `STALE_REGISTER_DAYS` (ONE constant in `@sms/types`, shared with the register's
  direct-edit window). Every rule is applied AT that moment — the day it files
  against, late-or-on-time, the term lock (judged from the REAL today), and a
  kiosk code is verified against the 30-second window it CLAIMS, so an offline
  clock-in is still proof of presence. The device corrects its own clock from
  each reply's `Date` header (`lib/offline/clock.ts`).
  // GOTCHA: the evening staff day-close writes SYSTEM/ABSENT for anyone not
  // clocked in; an offline clock-in syncing after 19:00 REPLACES that row
  // rather than being swallowed by "already clocked in". A row a person wrote stands.
- **THE OUTBOX** (IndexedDB `maestro-offline`): sent oldest-first, one at a time,
  stopping at the first passing failure so nothing overtakes it; only ever sent
  as the person who recorded it; a final refusal goes to ATTENTION with the
  server's words and is never dropped. It survives sign-out; the offline LISTS
  (class rolls, the scan directory) do not — wiped on every sign-out, on idle
  sign-out (the "Still there?" dialog is the presence check and works offline),
  and when a different person signs in on the device; 24h max age.
- **PAGES THAT OPEN OFFLINE** are exactly `OFFLINE_PAGES` (`/attendance`, `/scan`,
  `/kiosk`, `/leave`, `/sync`), listed in BOTH `public/sw.js` and
  `OfflineProvider` (a test asserts they agree). Their last copy is kept ≤12h and
  wiped on sign-out; every other page still never persists rendered data, and
  `/api/*` is never cached. A soft navigation is not a navigation, so the app
  asks the worker to keep a page it opens (`keep-offline-page`, hourly at most).
- Offline READS are bounded by school size, never age: `GET /members/scan/directory`
  (ACTIVE members, roster fields only, one query, tuples, audited) and
  `GET /hr/attendance/kiosk/codes` (the next `KIOSK_OFFLINE_HOURS` of codes, held
  in the display's MEMORY only, audited).
- NOT offline, by design: payments, approvals, anything maker-checker.
- The scan desk's directory is ONE set-based SQL query (no per-row lookups), pinned against real Postgres by `test/offline/offline-against-real-postgres.e2e-spec.ts` — the unit doubles never ran SQL and two wrong column names shipped past them.
