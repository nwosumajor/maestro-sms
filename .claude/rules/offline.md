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
- **PHASE 2: marks, registration, read-only pages.** A mark entered offline carries
  `expected` (what each CHANGED component was on the device);
  `staleComponents` refuses it with a 409 naming both values if that component
  moved since — never last-writer-wins on a grade, and only CHANGED components
  are compared, so a CBT exam push does not block an offline class note.
  Publishing is refused on the device while any item waits to sync (the batch
  would silently leave them out). Pupils registered offline are DRAFTS (a third
  IndexedDB store, `drafts` — NOT wiped on sign-out, owner-only) and are
  submitted as ONE `POST /admin/students/import` batch through the outbox: the
  existing maker-checker import, matched on admission number, so no new way to
  create a pupil exists. `/gradebook`, `/timetable`, `/classes`, `/admin/import`
  joined `OFFLINE_PAGES`. DB version 2 only ADDS a store; `offline.html` opens the
  database WITHOUT a version so it can never trigger an upgrade.
- **THE DEVICE MUST NOT FILL UP OVER YEARS.** Rolls are kept per class PER DAY, so
  a list past `CACHE_MAX_AGE_MS` is DELETED when the app opens
  (`pruneOfflineLists`), not merely ignored — otherwise a phone gathers a dead
  copy per class per school day for ever. The register's prefetch skips a class
  whose roll for today is already kept (it re-fetched every class on every visit).
- **PHASE 3: CBT exams survive a dropped connection.** The exam room keeps every
  answer in a per-sitting LOG on the device first (`lib/offline/exam-log.ts`, the
  `drafts` store, owner-only, cleared once the paper is closed and confirmed) and
  sends unconfirmed answers in ONE batch to `POST …/sittings/:id/sync` (both
  doors, `/cbt` and `/scholarships`, ONE schema `cbt/sync-schema.ts`).
  `CbtService.syncAnswers`: the clock stays server law — an answer counts only if
  GIVEN by the deadline (+ `SUBMIT_GRACE_MS`), and the batch must ARRIVE within
  `OFFLINE_EXAM_SYNC_WINDOW_MS` (8h) of the end; the NEWEST answer per question
  wins (`cbt_sitting.answerTimes`, stamped by every save path); a MARKED theory
  answer is not changed; a SUBMITTED paper takes nothing; an EXPIRED one takes
  what was given in time and is RE-SCORED by the one `scoreOf`. Every answer not
  taken is COUNTED in the reply. A late arrival is recorded on the sitting
  (`lateSyncAt`/`lateSyncAnswers`) and shown on staff results — a fact, never a
  penalty (Golden Rule #8), and not an integrity signal (no consent question: it
  is about the paper, not behaviour). The countdown runs on the SERVER's clock.
  A paper that ends with no connection is CLOSED on the device and its answers go
  through the outbox with `submit: true`; it stays closed across a reload.
  Exam pages open offline via `OFFLINE_PAGE_PREFIXES` (`/cbt/sitting/`,
  `/scholarships/sitting/`) — the kept page holds the questions, never the key.
- **THE SCHOOL SEES WHAT ARRIVED, NEVER WHAT WAITS.** `/admin/offline-sync`
  (`GET /admin/offline-sync`, `offline.sync.read`: principal / school_admin,
  audited, read-only) reads `offline_submission`: the last 30 days of outbox
  sends — who, what, done-on-device vs arrived, SAVED / REFUSED (the server's own
  `message`, never the stored body) / PROCESSING, a stuck count (PENDING > 5 min)
  and who last sent. A refusal used to be known only to the sender's device.
  The outbox sends `X-Offline-Recorded-At` (its `occurredAt`) and
  `X-Offline-Label` (URI-encoded) beside the key; the BFF forwards them ONLY with
  a key, and `offlineReportFields` DROPS a bad value to null rather than refusing
  — they feed the report and decide nothing. Work still WAITING on a device
  cannot be listed (the server has not got it) and the page says so.
  `OFFLINE_ROUTE_KINDS` names every offline door; gate
  `the-offline-sync-report.spec` computes the doors from the controllers.
