---
paths:
  - "apps/api/src/game/**"
  - "apps/api/src/game-socket/**"
  - "apps/game-server/**"
  - "packages/game-engine/**"
  - "packages/game-transport/**"
  - "apps/web/components/game/**"
  - "apps/web/app/**/games/**"
---

# The Dead & Wounded game platform

Part of the project contract (CLAUDE.md), split out by topic. It loads when you work on the paths above; the root CLAUDE.md always applies as well.

## MODULE: Dead & Wounded Gaming Platform — BUILT (spec: `DEAD_AND_WOUNDED_PLATFORM_SPEC.md`)
A competitive number-guessing game (Bulls & Cows / Mastermind family) with five
game modes built on one shared, pure scoring engine. The FULL spec lives in
`DEAD_AND_WOUNDED_PLATFORM_SPEC.md` at the repo root — READ IT before any work on
the game. The entire spec §11 build sequence (steps 1–8) is now implemented;
typecheck (13/13 turbo tasks) and the 118 game-engine unit tests pass. The DB-backed
e2e/RLS suites need a provisioned Postgres (TEST_DATABASE_URL app role +
TEST_ADMIN_URL superuser) and run in CI / locally-with-creds, not the sandbox.

BUILT (spec §11 steps 1–8) — **the per-step detail is in the SPEC, which this
file tells you to open; what follows is only what a change is taken against.**
- **Where each mode lives**: pure scoring `packages/game-engine/scoring.ts`
  (length is a PARAMETER, N=4/5/6); in-memory transport `apps/game-server`;
  durable modes in `apps/api/src/game` — duel `game.service`, league/knockout
  `competition.service` (+ pure `game-engine/competition.ts`), class race
  `race.service`, elimination ring `ring.service`, per-school config
  `game-settings.service`, cross-school arena `ultimate.service`. RLS 18–21;
  race/ring add columns only and reuse the `game` policies.
- **Server authority is absolute.** Secrets are server-only, never serialized,
  cleared on finish; scoring, turn order, finish order and win detection are
  computed server-side; every secret and guess is re-validated (N distinct
  digits). A racer sees only their OWN guesses; a ring cracker inherits the
  eliminated player's history via `eliminatedById` and nobody else does.
- **Ring and race own their lifecycles** and do NOT route through GameService;
  league matches DO (its `finish` hooks `afterMatchFinished`, one-way, no cycle).
- **`effectiveGameSettings`** merges the school's row over platform defaults and
  is what gates opening a game and supplies difficulty, race rate-limit, ring
  turn limit and league window — consulted via a tx helper, not the constructor.
- **The Ultimate arena is the one deliberate tenant crossing**, in two opposite
  halves: an RLS-EXEMPT cross-school arena carrying NO PII (handle, school NAME,
  scores — nothing else crosses), and TENANT-SCOPED governance
  (`UltimateEnrollment` school opt-in, `UltimateConsent` guardian consent,
  `UltimateEntryLink` the ONLY userId↔participantId map). Entry needs BOTH
  consent tiers AND the school's `crossSchoolEnabled`.
- **Permissions**: `game.play` / `game.leaderboard.read` broadly;
  `game.league.create`, `game.race.open` (teacher own-class), `game.race.tournament`,
  `game.match.moderate`, `game.settings.manage` (school_admin ONLY — principal is
  operations, not configuration), `game.ultimate.admin` (super_admin,
  NON_ELEVATABLE) / `.enroll` / `.consent`. Every mutation, consent change and
  arena entry is audited.

The full §11 build sequence is COMPLETE. `game.ultimate.*` perms are now seeded.

**Game web UI is BUILT** (`apps/web/app/(app)/games/*` + `apps/web/components/game/*`):
a permission-gated Games section reachable from the AppShell nav (gated on
`game.leaderboard.read` so students/teachers/principal/school_admin all see it).
A hub (`/games`) offers Quick Duel + Elimination Ring start buttons, an open-duels
join list, a teacher Class-Race opener, a Leagues/Knockouts list + create form
(`game.league.create`), an Ultimate entry point, and the school GameSettings form
(`game.settings.manage`). Per-mode play screens are LIVE over the `/ws/watch` push
bridge with a REST poll fallback (see "Live push" below): `/games/duel/[id]`
(`DuelPlay`), `/games/ring/[id]` (`RingPlay`, incl. inherited-history reveal +
turn countdown), `/games/race/[id]` (`RacePlay`), `/games/league/[id]`
(`LeagueView` — live standings + matches linking to the duel screen), and
`/games/ultimate` + `/games/ultimate/[id]` (`UltimatePlay` handle entry +
live cross-school leaderboard, plus staff enroll/consent and super_admin create via
`UltimateAdmin`). Shared client primitives (`play-ui.tsx`):
`GuessForm`/`GuessList`/`ScorePips`/`useLiveGame` (WS-primary + poll fallback;
`usePolled` remains for non-live lists)/`LiveDot`/`postSms` + a client-side
N-distinct-digit pre-check (server re-validates). All screens consume
`Serialized<…>` DTOs and gate affordances with `hasPermission`.
The hub also lists joinable Class Races via `GET /races` (`RaceService.listRaces`
→ `RaceSummaryDto[]`): relationship-scoped exactly like the per-race view
(school-wide staff see all open races; teachers see races for classes they teach;
students see races for classes they're enrolled in, plus any they've joined),
LOBBY/ACTIVE only, no target ever serialized; covered by a relationship-scoping
case in `race.service.e2e-spec.ts`. Verified by `tsc --noEmit` (web typecheck clean; the only
diagnostic is the Next TS-plugin 71007 "serializable props" warning on shared
client-to-client components — editor-only, not a tsc/CI failure).

**Live push — BUILT** (`apps/api/src/game-socket`, `GameEventsService`, web
`useLiveGame`). The durable REST core stays the SOLE authority; live updates are a
thin read-only spectator bridge layered on top:
- `GameEventsService` (`apps/api/src/game/game-events.service.ts`) — an in-process
  pub/sub. Each durable mutation, AFTER its tx commits, emits the changed id
  (gameId; for league matches ALSO the `competitionId`; for Ultimate the GLOBAL
  arena competition id). Carries NO data and NO authority — just an id nudge — so
  it can't become a second source of truth or leak across tenants. **Cross-instance
  via Redis** (`RedisPubSubService`, `apps/api/src/common`): the producer delivers
  to its OWN local subscribers directly and fans the nudge to other ECS tasks over
  Redis pub/sub (echo-skipped by per-instance id → exactly-once); degrades to the
  original process-local EventEmitter when Redis is absent (`REDIS_PUBSUB_DISABLED`
  or unreachable). The SAME `RedisPubSubService` also fans `ModuleEntitlementService`
  cache invalidation across tasks — so a billing/operator subscription write on one
  replica drops the stale entitlement on ALL replicas (channel `entitlement:invalidate`),
  not just the one that handled the request.
- `GameSocketGateway` hosts `ws` on the SAME http server via the `noServer`
  upgrade pattern, claiming only `/ws/*`. `/ws/duel|ring|race|arena` are the
  in-memory step-2 transport; `/ws/watch?mode=…&gameId=…` is the durable bridge:
  on each matching nudge it re-reads the RLS-scoped, viewer-redacted view via the
  matching durable service and pushes it — exactly what the mode's HTTP GET
  returns. EVERY durable mode, each gated on `leaderboard.read` like its GET: `duel`
  `ring` `race` `league` `ultimate` (pseudonymous board, no PII) and the classroom
  `quiz` `hangman` `typing` `checkers` `chess`; plus `hub` (no id; the school's open
  duels + races, nudged by `emitLobbyChanged` on every lobby-moving commit).
  Dispatch is PER GAME (`onGame(id)`), and pushes are SERIALISED + coalesced per
  socket, so an older read can never overwrite a newer state. 404-not-403 +
  token identity. Handshake: HS256 `?token=` from `GET /api/ws-ticket`. Measured on
  the stack: 25/25 pushes across every kind, median 51 ms, max 142 ms. Tests:
  `game-socket.gateway.spec.ts` + `game-events.service.spec.ts`.
- Web `useLiveGame` (`play-ui.tsx`): ws-ticket, watch socket, `{type:"state"}`
  frames; polls only while the socket is down, NEVER in a hidden tab (nor does
  `usePolled`), and reconnects with backoff. No game screen polls instead
  (gate `a-screen-that-says-it-stopped-moving`). `LiveDot`: Live / Polling / Not updating.
- Routing: local `infrastructure/nginx` proxies `/ws/` → backend; cloud Terraform
  forwards ONLY `/ws/*` to a dedicated API ALB target group (secret-header-gated
  listener rule; REST still flows web→api via Cloud Map). Dev sets
  `NEXT_PUBLIC_WS_URL=ws://localhost:3001`; behind nginx/CloudFront it's same-origin.

Still in the in-memory step-2 transport only (NOT the durable bridge): the live
turn timers / 15s countdown / hard-disconnect handling for actively-played
sockets.

**FULL-STACK VERIFIED end-to-end (2026-06-27) — a SNAPSHOT OF THAT DATE**, whose
counts have rotted; coverage is kept honest by the COMPUTED gate in
`rls.e2e-spec.ts` (every `schoolId` table needs a cross-tenant case), not prose.
// GOTCHA from that run: a winner's cracking guess NECESSARILY equals the secret
and legitimately shows in the move log, so `not.toContain(secret)` over the whole
view was wrong — assert the UN-cracked secret never leaks and the stored column
is cleared. And those DB suites `describe.skip` without `TEST_DATABASE_URL` +
`TEST_ADMIN_URL`, so they had never once executed before it.
Binding points even from here:
- Build order: pure scoring engine first (variable length — 4/5/6 distinct
  digits; `length` is a PARAMETER, never hard-coded; test N=4/5/6), then a
  standalone 2-player online game (WebSockets, server-authoritative), then SMS
  integration, then the five modes. The cross-school "Ultimate" mode is built
  LAST (spec §10 build sequence).
- Server authority is absolute: secrets stored server-side only and NEVER sent to
  an opponent's client; scoring, turn order, finish order, and win detection are
  computed server-side; clients are display-only. Validate every secret/guess
  server-side (N distinct digits 0–9).
- Tenant model: all per-school game tables are tenant-scoped (non-null `school_id`
  + RLS) and follow the standard built-module pattern (relationship scoping,
  404-not-403, audited mutations, an RLS-e2e cross-tenant case). The ONE exception
  is the cross-school "Ultimate" arena — a deliberately separate, super_admin-
  gated cross-tenant surface (spec §7) that must NEVER leak student PII or other
  tenant data across the boundary; document exactly which fields cross it.
- New-table mechanics follow "Repo workflow & gotchas": add `prisma/rls/NN_*.sql`,
  register it in `docker-entrypoint.sh` (`apply_rls`), add the RLS-e2e case +
  FK-ordered afterAll cleanup. `TenantTx` is `Prisma.TransactionClient`, so new
  models are typed automatically — do NOT hand-edit it or add `any` casts.
- Type-safety spine applies: server DTOs in `packages/types/src/dto/`, web consumes
  `Serialized<XDto>`; `game.*` permissions are `<DOMAIN>_PERMISSIONS` constants in
  `packages/types/src/permissions`, added + seeded in `seed.ts` ONLY when the
  module is built (spec §8 has the finalized set and the Principal=operations /
  School-Admin=configuration split). Don't add unused permissions now.
- Minors' privacy (Golden Rule #5): display names within a school; handles —
  never real names — across schools; cross-school play requires two-tier consent
  (school enrollment + a per-student guardian consent flag), audit-logged.
