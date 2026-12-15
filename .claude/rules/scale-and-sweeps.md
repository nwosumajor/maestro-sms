---
paths:
  - "apps/api/src/**"
  - "apps/api/src/worker.ts"
  - "infrastructure/**"
---

# Scale, queries and background sweeps

Part of the project contract (CLAUDE.md), split out by topic. It loads when you work on the paths above; the root CLAUDE.md always applies as well.

## Busy is not broken — a full connection pool answers 503, not 500
Every tenant-scoped read opens a transaction (`runAsTenant` sets the RLS GUC in
one), so a full pool raises Prisma **P2028** (P2024 for a plain query), and both
fell through to 500 "Internal server error". Driving 1,500 schools' analytics at
30-way concurrency failed **1,358 of 1,500**. The work is fine — a 1,200-pupil
school renders in ~250ms alone and 32-way concurrency over small schools fails
none; it is a few LARGE tenants that empty the pool (30 at once failed 24 of 40).
Now 503 + `Retry-After: 5` saying nothing was changed and to retry, logged at
WARN — a real fault is still a loud 500. The pool is sized in TERRAFORM
(`db_app_connection_limit`, 8 per task) and the PLAN FAILS if `api_max_count` x
it exceeds `db_app_connection_budget` — tasks x limit is what the DB sees.

## An inbox orders by LAST ACTIVITY, and seeks on the column it orders by
`reply` bumps `messageThread.updatedAt` on every message; `listThreads` ordered
by `createdAt` and read it for nothing, so a conversation never moved. Measured
on a teacher with 400 threads: a parent replied at 06:15 and that thread sat at
**position 400** while page 1 showed older activity. Now `updatedAt DESC, id
DESC` with `seekWhereOn`/`toPageOn` cutting the cursor on the SAME column, plus
the matching index (migration `20260909000000`). // GOTCHA: a cursor cut on a
different column than the ordering does not mis-sort, it SKIPS whole runs of
rows. // GOTCHA: paging on a MUTABLE key can show a bumped row twice or miss it
— the accepted cost of a recency-ordered inbox, and far better than a message
from today at position 400. `POST /messages/threads` takes `recipientId`, SINGULAR.

## A gate whose SET is hand-kept only guards what somebody remembered
`a-sweep-that-was-behind-and-said-nothing` checked a HAND-KEPT array of four
filenames, while the gate beside it computed its set by walking the BullMQ
processors and said so in a comment. Three capped MONEY sweeps were therefore
never checked: the overdue fee reminder (5,001 overdue invoices, 2,000 taken,
**no `orderBy` at all**, so the same 2,000 plausibly every week), the late-fee
sweep, and mobile-money recovery — where every stranded intent is a payer
already DEBITED while their invoice stays open. The set is computed now, from
the processors, following ONE HOP into the services a swept method calls
(`test/support/sweep-services.ts`, shared with the sibling gate).
// GOTCHA: **a warning is not a signal.** Two of the three already logged on
// hitting their cap and still returned a summary `JobRunsService` read as
// clean, so the console showed an ordinary line while a school fell further
// behind nightly. A count nobody surfaces is a count nobody acts on.
// GOTCHA: the gate's own `methodBody` took the first `{` after the method
// name, which for `): Promise<{ reminded: number … }> {` is the RETURN TYPE —
// the capped read was invisible because the gate was reading a type.

## A capped sweep must report its BACKLOG, not just what it took
Every scheduled sweep bounds its read, deliberately, and each reported only what
it TOOK — so a run that cleared its 500 and left 100,000 behind read exactly like
one that emptied the queue. Measured at 3,500 schools after a queue outage
stranded 21,918 deliveries: three hourly runs each returned `scanned=500
requeued=500 failed=0`, every console signal green, 21,858 families still
waiting. **`backlog` is a FOURTH fact**: not `failed` (tried and could not), not
`skipped` (not due), not `unreachable` (about the data) — DUE work queued behind
a cap. Every capped sweep reports it, counting with the SAME predicate its page
uses, named once so they cannot drift. `JobRunsService` reads it like `failed`
(opt-in, null = no notion of one) and the console shows a **Behind** badge; a
real `failed` outranks it. Gate: `a-sweep-that-was-behind-and-said-nothing`.
// GOTCHA: adding one `count()` broke six existing doubles — each must now count
the SAME set its `findMany` draws from, or it passes against a service computing
the backlog from the wrong predicate.
// **AND A CAP ONLY ADVANCES IF TAKING A ROW REMOVES IT FROM THE PREDICATE THE
PAGE IS DRAWN FROM.** The declined-applicant purge paged over APPLICATIONS and
wrote only to `document_submission`, so the same 500 matched every night for
ever: run 1 cleared 409 files, runs 2-4 cleared NONE, 191 birth certificates
held permanently while `backlog` sat frozen at 475,036 — which reads as
"behind", never as "stuck". Page the WORK, count the backlog on that predicate.
// **WHERE THE ROW CANNOT LEAVE, MARK IT** — an unpaid invoice stays overdue, so
the fee reminder's oldest-first cap chased the SAME 2,000 families weekly and
the 100 newest arrears never, and ordering by due date is what made that
certain rather than merely likely. Order by what the sweep CHANGES
(`lastRemindedAt`, NULLS FIRST), and never mark work nobody was told about.
// Both hid behind doubles ignoring `take`/`orderBy`; the backlog GATE went
blind on the first fix because `hasLiteralTake` knew `take:` and not `LIMIT`.

## PURGING A TENANT: index the referencing columns first
The 73 unindexed FKs into `user` are harmless until somebody hard-deletes a
tenant's users, then every delete seq-scans each of them: a 1,500-school fixture
ran **25 min without committing**. The remedy works as written — 23 temporary
indexes on the referencing columns in **1.2 s**, the delete then committing
**1,370,900 rows in 3 m 6 s**, indexes dropped after. At 2.5M users even that
needs per-school batches: `docs/RUNBOOK-SCHOOL-MIGRATION.md` §11 (DISABLE first).

## Background jobs: a sweep that skipped a school must SAY so
`JobRunsService.failedCount` reads a **`failed`** field off each job's stored
summary, and the operator's jobs console renders it as `lastFailed`. **A
cross-tenant sweep that catches PER SCHOOL does not throw**, so `lastOk` stays
true and every other signal is clean — a run that skipped four schools looks
exactly like a run that did the fleet. Ten sweeps were missing it; they all
count now, and `a-sweep-that-skipped-a-school-and-said-nothing.spec.ts` walks
every BullMQ processor, resolves the service it drives, and fails on one that
catches-and-logs without incrementing a `failed` counter.
// The convention is NARROW: `failed` is work this run could not do. It is not
`skipped` (work that was not due) — two sweeps folded a failure into that and
hid it inside a number that reads as normal — nor an `unreachable` (a fact
about the data). A processor must also RETURN the count: `record()` files
whatever the callback gives it, and one job dropped `failed` between the
service and the processor.
// **A MANUAL TRIGGER MUST MATCH THE PERMISSION THAT GATES IT.** The exeat
route was gated on per-school `hostel.manage` and ran the FLEET sweep: at 500
schools one registrar's press alerted 499 other schools' guardians and consumed
their pending alerts, in 12.6 s. Manual triggers are either scoped to the
caller's school (this one now is) or gated on a platform permission, the way
dunning and reconciliation are. Check the job catalogue's declared `scope`
against what the handler actually does.
// **AND WHEN THAT CHECK WAS FINALLY RUN PROPERLY, FOUR MORE WERE THERE.**
Reading each declared `scope` against the roles that actually HOLD its
permission found the archive sweep, the breach-deadline clock and the
declined-applicant purge (principal + school_admin) and the stranded-delivery
sweep (`notification.send` — every TEACHER), all running the fleet. Measured:
one demo principal's press wrote 500 permanent archives into 500 OTHER schools,
3,500 -> 4,000. `a-fleet-sweep-one-school-could-fire.spec.ts` reads the
catalogue as DATA and the role map and now fails on the next one.
// A third scope, **CALLER**, names what these are: the fleet for a platform
operator, the caller's own school for anyone else. Its route admits EITHER
permission (`@RequirePermission` already means "any one opens the route") —
without that the operator was 403'd on their own console's button, because
these asked for a permission only a school role holds and there is no
super_admin permission bypass.
// **A CATALOGUE NOTHING TYPE-CHECKS IS PROSE.** `SCHEDULED_JOBS` was a bare
`as const`, so two entries carried a manual trigger with NO `scope` at all and
the console's whole scope split silently did not apply to them. Declared
`ScheduledJob` and applied it with `satisfies` (which keeps the literal key
types `JobKey` is built from).
// **AND `where` IS A CLAIM.** Six jobs named the page their control lived on
and had no button there — including one that matched only because the page
reads `integrity/retention/run`**s**, the run HISTORY. There is one shared
`SweepButton` now, and `run-now.spec` walks the web tree and fails on a
school-pressable job nothing POSTs to. Match the WHOLE path: `includes()` let
`.../runX` vouch for `.../run`.
// GOTCHA: those buttons sit on SERVER components, so every prop must be
SERIALISABLE. A `describe={(r) => …}` typechecked, built, and passed 5,963
tests, then threw `Functions cannot be passed directly to Client Components` at
SSR — five pages rendering their loading shell and nothing else. Keep the
wording inside the client module so the TYPE is the gate.

## MEASURE AT THE LEVEL A USER MEETS, NOT ONLY IN EXPLAIN
A lifetime `groupBy` on a partitioned table is 64.8ms planning / 3.5ms execution —
and the ENDPOINT cannot tell 63 partitions from 15 (24ms vs 26ms). Postgres caches
the plan PER PREPARED STATEMENT PER CONNECTION (first EXECUTE 18.4ms, then 0.8ms)
and Prisma pools connections, so it is paid once per connection, not per request.
EXPLAIN forces a fresh plan; production does not. **Three unbounded reads found by
a sweep were therefore LEFT ALONE.**
// **What DOES degrade is HYDRATION.** `/operator/analytics` fetched every
`student_profile` on the platform for two histograms: 0.5s at 0 pupils, 3.2s at
200,000, against 64ms for the same question as an aggregate — 4.5M rows and ~70s
at the 5,000-school target. The per-school sibling already did it in SQL.
// **The PUBLIC front door shipped the fleet**: `/public/schools` returned every
school unpaged and unsearchable (678 KB, 631ms, the slowest page in the app), its
own comment conceding the shape and answering with a rate limit — which bounds how
OFTEN the cost is paid, not the cost. Paged + searched in SQL: 6.8 KB, 42ms.
// GOTCHA: a route on the PUBLIC controller without `@Public()` answers 401, and
the only symptom was a school's own enrol link silently not preselecting it.

## O(lifetime) ALSO ARRIVES AS PARTITION COUNT — the SLICING pays, not the planning
An aggregate over `attendance_record` with no date predicate PLANS every partition
(unbounded 88.6ms planning / 9.4ms execution; bounded to a year 0.58 / 1.3), and
planning tracks the PLATFORM's age. **Bound every aggregate over a partitioned
table by date; make the PAGE a window, not a slice** — and keep at most ONE
unbounded pass (the lifetime audit total), returning the SPAN so the total needs
no second scan.
// GOTCHA: **a window is anchored on the RECORD, not on today** — counted back
from today it lands after a LEAVER's final register: an empty page 1 under a total
saying thirty months exist, and a leaver is this screen's likeliest reader.
// GOTCHA: Postgres REFUSES a partition for a month with rows already in DEFAULT;
`AuditPartitionService` detects it and counts `failed`, and there is no remedy tool.
// GOTCHA: **an unindexed FK is harmless until somebody PURGES.** A user delete is
checked by `audit_log."actorId"` on a PARTITIONED table with no index on it, so it
scans every partition: 12 minutes without finishing. The remedy works — 71
temporary indexes in 0.9s, then 410k rows in 8m36s — but the recorded
"1,370,900 rows in 3m6s" is ONE fixture, not a rate.
