# Runbook — incident response & post-mortem

> **The goal of an incident is to restore service. The goal of a post-mortem is to
> make sure you never fight that incident again.** Do them in that order, and
> never skip the second one because the first one worked.

This runbook covers MAESTRO-SMS running on AWS (`infrastructure/terraform/`). It
is written to be followed at 3am by someone who did not write the code. Every
command is real and uses this stack's actual resource names.

Companion documents:
- **`RUNBOOK-BACKUP-RESTORE.md`** — backups, PITR and the restore drill. §7 here
  hands off to it.
- **`PRODUCTION_DEPLOYMENT.md`** — first-time deploy and configuration.

---

## 0. Set these once, at the top of every incident

Everything below assumes these are exported. Do this first — it prevents the
classic 3am error of running a destructive command against the wrong environment.

```bash
export AWS_REGION=<your-region>
export PROJECT=sms                 # var.project
export ENV=prod                    # var.environment
export NAME="${PROJECT}-${ENV}"    # local.name — every resource is prefixed with this
export CLUSTER="$NAME"             # the ECS cluster IS local.name

# Sanity check you are pointed at the right account BEFORE touching anything.
aws sts get-caller-identity --query '[Account,Arn]' --output text
```

---

## 1. Severity — decide this first, in under a minute

Severity drives everything else: who you wake, how fast you communicate, and
whether you are allowed to take risky shortcuts.

| Sev | Meaning | Examples | Response | Comms |
|---|---|---|---|---|
| **SEV-1** | Data at risk, or every school is down | Tenant isolation breach, data loss/corruption, credential exposure, total outage | **Immediately**, drop everything | Notify affected schools within **1 hour** |
| **SEV-2** | Major function broken for many users | Payments not landing, nobody can log in, one school fully down | Within **30 min** | Status update to affected schools same day |
| **SEV-3** | Degraded but usable | Slow pages, one module failing, scheduled job missed | Next working hour | Only if a user reported it |
| **SEV-4** | Cosmetic or single-user | Layout bug, one user's odd state | Normal backlog | Reply to the reporter |

**Two rules that override the table:**

1. **Anything touching tenant isolation is SEV-1**, even if only one record and
   even if you think it is a display bug. One school seeing another school's data
   is the failure this entire architecture exists to prevent. Go to §5.9.
2. **Anything touching minors' data is SEV-1** — student PII, medical records,
   integrity telemetry. NDPR obligations start running from the moment you know.

---

## 2. First five minutes — triage

Do not start fixing yet. Establish *what* is broken and *whether you caused it*.

### 2.1 Is it actually down, and for whom?

```bash
APP_URL=$(cd infrastructure/terraform && terraform output -raw app_url)

# 1. EDGE — CloudFront -> ALB -> web service. What a school actually hits.
curl -sS -o /dev/null -w 'edge : %{http_code} in %{time_total}s\n' "$APP_URL"

# 2. WEB LIVENESS — the ALB's own probe. Proves ONLY that Next.js is serving:
#    it does not touch the API or the database, by design (keep it cheap).
curl -sS -o /dev/null -w 'web  : %{http_code} in %{time_total}s\n' "$APP_URL/api/health"

# 3. FULL CHAIN — edge -> web -> API (over Cloud Map) -> Postgres. This is the
#    one that actually tells you the stack works. It is a public, unauthenticated
#    read that requires a real DB query to answer.
curl -sS -o /dev/null -w 'chain: %{http_code} in %{time_total}s\n' "$APP_URL/api/public/plan-pricing"
```

> **Do not stop at `/api/health`.** It is the web tier's liveness probe and
> returns `{"status":"ok"}` without consulting the API or the database — during a
> total API outage it still answers 200. Probe 3 is the honest one. The API's own
> `/health` is **not reachable from the internet**: the ALB forwards only `/ws/*`
> to the API target group, and REST flows web→api internally over Cloud Map.

| edge | web | chain | Meaning | Go to |
|---|---|---|---|---|
| 200 | 200 | 200 | Not an outage — a specific feature or one tenant | §5.6–§5.12 |
| 200 | 200 | 5xx | **API or database is down**; the web tier is masking it | §5.1, then §5.3 |
| 200 | 200 | slow | Saturation or a slow query | §5.2 |
| fail | 200 | — | CloudFront / WAF / DNS — the app is fine | §5.1, WAF subsection |
| fail | fail | fail | Platform-wide | §5.1 |
| 403 | — | — | WAF is blocking | §5.1, WAF subsection |

### 2.2 Did a deploy cause this?

**Ask this before anything else.** Most incidents are self-inflicted and the
fastest fix is undo, not diagnosis.

```bash
# When did the services last change?
aws ecs describe-services --cluster "$CLUSTER" --services "$NAME-api" "$NAME-web" \
  --query 'services[].{svc:serviceName,status:status,running:runningCount,desired:desiredCount,updated:deployments[0].updatedAt,rollout:deployments[0].rolloutState}' \
  --output table

# And what did we ship?
gh run list --workflow deploy --limit 5
```

**If a deploy landed within ~30 minutes of the symptom, treat it as the cause
until proven otherwise. Roll back first (§6), diagnose afterwards.** A rollback
takes minutes; root-causing a bad release under pressure takes hours.

### 2.3 What is the blast radius?

```bash
# Which alarms are actually firing?
aws cloudwatch describe-alarms --state-value ALARM \
  --query 'MetricAlarms[].{alarm:AlarmName,since:StateUpdatedTimestamp}' --output table
```

The 12 configured alarms and what each one really means:

| Alarm | Threshold | Read it as |
|---|---|---|
| `-alb-target-5xx` | >10 | **The app is throwing errors.** Go to logs/Sentry. |
| `-alb-elb-5xx` | >10 | The **load balancer** couldn't reach a healthy task. §5.1 |
| `-{svc}-latency-p95` | >2s | Saturation, or a slow query. §5.2 |
| `-{svc}-unhealthy-target` | ≥1 | Tasks failing health checks — often a crash loop. §5.1 |
| `-{svc}-cpu-saturated` | >85% | Under-provisioned or a hot loop. §5.2 |
| `-rds-cpu` | >80% | Query problem far more often than a size problem. §5.3 |
| `-rds-storage` | <5 GB | **Urgent** — a full disk stops all writes. §5.3 |
| `-rds-connections` | var | Connection leak or pool misconfiguration. §5.3 |
| `-rds-memory` | <200 MB | Working set exceeds the instance. §5.3 |
| `-redis-*-memory` | >80% | Cache pressure; evictions are next. §5.4 |
| `-redis-*-evictions` | >0 | **Already evicting** — sessions/entitlements churning. §5.4 |
| `-site-down` | 3 fails | Route 53 says the site is unreachable from outside. §5.1 |

Alarms notify the SNS topic `$NAME-alerts` → the address in `var.alert_email`.
**If you are not receiving these, that is itself a SEV-2** — fix the subscription
before the next incident, not during it.

---

## 3. Communicate early — a silent outage is a bigger outage

Schools tolerate downtime far better than silence. During exam weeks or fee
deadlines they will not tolerate either, so lead with a time.

**Within 15 minutes of confirming SEV-1/SEV-2**, send something like:

> We are aware of an issue affecting [what] since [time]. Your data is safe and
> nothing has been lost. We are working on it and will update you by [time +30m].

Rules that keep trust intact:
- **Commit to the next update time, not to a fix time.** Then keep that promise
  even when there is no progress — "still working, next update at X" is fine.
- **Say what is safe.** Schools' first fear is lost records. If you know data is
  intact, say so plainly.
- **Never speculate on cause while still fixing.** An early wrong theory becomes
  the thing they remember.
- If money or student data is involved, get the facts straight before naming a
  cause — that message may end up in front of a regulator.

Channels: `support@majormaestro.com`, WhatsApp for urgency, and — if the app is
up — an in-app announcement. For SEV-1 affecting one school, phone the principal.

---

## 4. Diagnostic toolkit

### 4.1 Logs (structured JSON, via `nestjs-pino`)

Every request logs one line with `request_id`, `school_id`, `user_id`, method,
route, status and latency. Auth/cookie/step-up/webhook-signature headers are
**redacted** and the query string is stripped, so logs never contain a token.

```bash
# Live tail — the fastest way to see what's happening now.
aws logs tail "/ecs/$NAME/api" --follow --since 10m
aws logs tail "/ecs/$NAME/web" --follow --since 10m

# Errors only.
aws logs tail "/ecs/$NAME/api" --since 30m --filter-pattern '{ $.level >= 50 }'

# Everything one school did (tenant-scoped triage).
aws logs tail "/ecs/$NAME/api" --since 1h \
  --filter-pattern "{ \$.school_id = \"<school-uuid>\" }"

# Follow ONE request end to end — the id is in the x-request-id response header,
# so ask the reporting user for it.
aws logs tail "/ecs/$NAME/api" --since 1h \
  --filter-pattern "{ \$.request_id = \"<id>\" }"
```

Retention is **30 days** (`logs.tf`). Anything older must come from Sentry or the
audit log.

### 4.2 Sentry

5xx responses are captured with request and tenant context, then re-thrown
unchanged. Sentry is where you get a **stack trace**; CloudWatch is where you get
**frequency and blast radius**. Use both — Sentry alone will not tell you whether
one school or fifty are affected.

### 4.3 The audit log — the authoritative record of who did what

For anything involving money, access or student data, this beats logs and beats
memory. It is append-only and nobody can edit it.

```sql
SELECT "createdAt", "actorId", action, entity, "entityId", metadata
FROM audit_log
WHERE "schoolId" = '<school-uuid>'
  AND "createdAt" > now() - interval '2 hours'
ORDER BY "createdAt" DESC
LIMIT 100;
```

### 4.4 Getting a shell / a psql session

```bash
# Shell into a running task (ECS Exec must be enabled on the service).
TASK=$(aws ecs list-tasks --cluster "$CLUSTER" --service-name "$NAME-api" \
  --query 'taskArns[0]' --output text)
aws ecs execute-command --cluster "$CLUSTER" --task "$TASK" \
  --container api --interactive --command "/bin/sh"
```

**The database is in a private subnet and has no public endpoint.** Reach it via
a bastion or SSM port-forward, never by making it public — not even "just for a
minute during an incident". That minute is how databases end up on Shodan.

---

## 5. Playbooks by symptom

### 5.1 Site down, or 5xx storm

**Fastest path: is anything actually running?**

```bash
aws ecs describe-services --cluster "$CLUSTER" --services "$NAME-api" "$NAME-web" \
  --query 'services[].{svc:serviceName,running:runningCount,desired:desiredCount,rollout:deployments[0].rolloutState}' \
  --output table
```

| What you see | Cause | Action |
|---|---|---|
| `running` = 0 | Tasks can't start | Check stopped-task reason ↓ |
| `running` < `desired` | Crash loop | Check stopped-task reason ↓ |
| `rolloutState: FAILED` | Circuit breaker tripped | It **already rolled back** (`rollback = true`). Find out why before redeploying. |
| Healthy but 5xx | App-level errors | Sentry + `$.level >= 50` logs |

```bash
# WHY did a task die? This is the single most useful command in this document.
aws ecs describe-tasks --cluster "$CLUSTER" --tasks $(
  aws ecs list-tasks --cluster "$CLUSTER" --service-name "$NAME-api" \
    --desired-status STOPPED --query 'taskArns[0]' --output text
) --query 'tasks[].{stopped:stoppedReason,exit:containers[0].exitCode,reason:containers[0].reason}' --output table
```

Common causes, in the order they actually occur:

- **Secret missing or malformed** — a task that cannot read a Secrets Manager
  value dies instantly on boot. Check `secrets.tf` against what exists.
- **DB unreachable** — security group, or RDS failing over. §5.3.
- **Migration left the schema half-applied** — the deploy's migrate task failed
  but services rolled anyway. §5.5.
- **OOM** — `exitCode: 137`. Raise task memory, then find the leak.
- **The web tier does not know where the API is** — `exitCode: 1`, and the last
  line of the task log is `[boot] API_BASE_URL is not set…` or `[boot]
  API_BASE_URL must be http or https…`. **This is the check working**, not a
  fault to route around: the container refuses to serve rather than answer every
  page with 200 and "we couldn't load this just now". Fix the value in the task
  definition (`ecs.tf` sets it to the API's Cloud Map DNS,
  `http://<api-service>.<ns>:3001`) and redeploy. Do NOT unset the check —
  before it existed, this misconfiguration deployed GREEN and the site was dead
  with nothing in any log naming the cause.

**If the edge is 403 but the API is healthy — that is WAF.** `waf.tf` attaches
AWSManagedRulesCommonRuleSet (p1), KnownBadInputs (p2) and a per-IP rate limit to
CloudFront. A false positive usually looks like *one school, one action, always
fails* — a rich-text field or an upload tripping a SQLi/XSS signature.

```bash
aws wafv2 get-sampled-requests --scope CLOUDFRONT \
  --web-acl-arn <arn> --rule-metric-name common \
  --time-window StartTime=$(date -u -d '30 min ago' +%s),EndTime=$(date -u +%s) \
  --max-items 50
```

Fix by narrowing the rule with a scope-down statement — **never by removing the
rule group**. Turning off WAF to fix one form is trading a bug for exposure.

### 5.2 Everything is slow

Establish *where* the time goes before changing anything.

```bash
# ALB latency and volume over the last hour.
aws cloudwatch get-metric-statistics --namespace AWS/ApplicationELB \
  --metric-name TargetResponseTime --start-time $(date -u -d '1 hour ago' +%FT%TZ) \
  --end-time $(date -u +%FT%TZ) --period 300 --statistics Average Maximum \
  --dimensions Name=LoadBalancer,Value=<lb-id>
```

| Pattern | Likely cause | Action |
|---|---|---|
| ECS CPU >85%, RDS calm | Under-provisioned tasks | Autoscaling targets 60% CPU; raise `max_capacity` |
| RDS CPU >80% | A query, not the instance size | Performance Insights ↓ |
| Both calm, latency high | Downstream (gateway, email, S3) | Check provider status |
| Slow only for one school | Data volume or an unindexed path | Reproduce with their `school_id` |

**Performance Insights is enabled** on both writer and replica — go straight to
*Top SQL* and look for a query whose load changed. Do not resize the instance
before you have looked; the cause is nearly always one query, and resizing hides
it until it comes back worse.

Recent precedent worth knowing: a load test at 5,000 schools showed **the writer
idle** while the real fix was an entitlement-cache TTL. Measure, don't assume.

#### A wave of 503s with `Retry-After: 5` is the connection pool, not an outage

This has its own signature and its own fix, and it is the one slowness symptom
that is NOT a query problem.

Every tenant-scoped read opens a transaction — `runAsTenant` sets the RLS GUC
inside one — so when the Prisma pool is exhausted the request raises **P2028**
(**P2024** for a plain, non-transactional query). Both are translated to a
**503** carrying `Retry-After: 5` and logged at WARN, saying explicitly that
nothing was changed and the caller should retry. A genuine fault is still a
loud 500, so the two are distinguishable in the logs.

```bash
# Is it the pool? These log at WARN with the Prisma code in the message.
aws logs filter-log-events --log-group-name /ecs/sms-api \
  --filter-pattern '"P2028"' --start-time $(date -u -d '15 minutes ago' +%s)000
```

**What it means.** The work itself is fine. A 1,200-pupil school renders its
analytics in roughly 250 ms on its own, and 32-way concurrency over small
schools fails nothing. It is a handful of LARGE tenants arriving together that
empties the pool — 30 concurrent large-school reads failed 24 of 40 in
measurement, and 1,500 schools at 30-way concurrency failed 1,358 of 1,500.

**The fix is configuration, not code.** Terraform builds `DATABASE_URL` with
`connection_limit=<db_app_connection_limit>&pool_timeout=<db_pool_timeout_seconds>`
(defaults 8 and 10) — PER TASK. Change those variables and re-apply; never edit
the secret by hand, the next apply overwrites it.

Do not simply raise it to the ceiling: every task multiplies it, and exhausting
`max_connections` on RDS turns a slow request into a refused one for everybody.
The plan checks `api_max_count × db_app_connection_limit ≤
db_app_connection_budget` (150, for `db.t4g.small`'s ~190) and fails when it
does not fit — raise the budget only with a larger `db_instance_class`, or turn
on `enable_rds_proxy`, which decouples the two. A task at 0.5 vCPU is
CPU-bound long before 8 connections are busy, so a bigger pool rarely helps
there; more tasks, or more vCPU per task, does.

#### The daily Capacity workflow went red

`.github/workflows/capacity.yml` load-tests a production-built API every night
and judges the result against that runner's own history. Red means one run
fell **more than 20% below the median of the last five**, **more than 30% below
the best rolling median since the last rebaseline**, or **failed more than 1%
of its requests**. The job summary says which.

0. **Errors, not slowness?** If the summary says the failures were 429s, the
   per-school rate limit reached the API under test — the workflow sets
   `TENANT_RATE_LIMIT_PER_MIN` high for exactly this; check it still does.
1. **Re-run it once** (Actions → Capacity → Re-run). Shared runners are noisy;
   a single red with a green re-run is noise. A failing run is never recorded,
   so the bar was not lowered by it.
2. **Red twice: find the commit.** Compare the last green run's commit with
   this one — `git log <green-sha>..<red-sha> -- apps/api packages`. Look first
   at anything on the path EVERY request crosses: the PermissionGuard and its
   caches, `runAsTenant`, JWT verification, middleware. That is where the last
   regression lived (770 → 216 req/s: a key re-parsed per verification and a
   transaction per request, each invisible to every feature test).
3. **Profile rather than guess:** run the API under `node --cpu-prof` (exit it
   with `process.exit` on a signal so the profile is written), drive
   `apps/api/scripts/loadtest.mjs` at it, and read self time by package.
4. **A deliberate slowdown** (a new security check that must cost something)
   is accepted by re-running with **accept = true**, which records a
   rebaseline marker. That is a decision — say why in the PR that caused it.

Never compare the workflow's figures with a laptop's: they are different
machines, and a host-run API and a container differ by ~40% on the same one.

### 5.3 Database problems

**Storage <5 GB — treat as urgent.** A full disk makes Postgres reject writes:
every attendance mark, payment and grade fails.

```bash
aws rds describe-db-instances --db-instance-identifier "$NAME-pg" \
  --query 'DBInstances[0].{alloc:AllocatedStorage,max:MaxAllocatedStorage,class:DBInstanceClass,az:MultiAZ,status:DBInstanceStatus}'
```
Storage autoscaling should absorb this; if `max` is reached, raise it — this is
an online operation. Then find the growth: usually `audit_log` (partitioned) or
integrity telemetry whose retention sweep has stopped running (§5.11).

**Connections climbing** — check the pool, not the database. Every ECS task holds
a Prisma pool; `desired_count × pool_size` must stay under `max_connections`.
`rds_proxy.tf` exists for exactly this and pools safely with the RLS model,
because the tenant GUC is transaction-local.

**CPU >80%** — Performance Insights → Top SQL. Resist resizing first.

**Failover / instance replacing** — with `multi_az` this self-heals in 60–120s;
the app reconnects on its own. Without it you wait for the replacement. Nothing
to do but communicate (§3). `deletion_protection = true` and
`skip_final_snapshot = false` mean the data is safe either way.

### 5.4 Redis problems

Redis carries cache, rate-limit counters, BullMQ queues, and the pub/sub that
fans entitlement invalidation and live-game nudges across tasks.

**Evictions > 0 is the alarm that matters** — it means keys are being dropped.
Consequences here, in order of how much they'll hurt:

1. **Entitlement cache thrash** → modules flicker for schools mid-request.
2. **Rate-limit counters lost** → login throttling weakens.
3. **BullMQ jobs lost** → notifications and report generation silently stop.

The app degrades rather than dies without Redis (pub/sub falls back to
process-local), so a Redis outage is SEV-2, not SEV-1 — but **queued background
work is genuinely lost**, so afterwards check whether notifications and
scheduled sweeps actually ran.

### 5.5 A deploy went wrong

The pipeline is: OIDC → build/push ECR → point one-off task defs at the new image
→ **run the migrate task and wait** → roll services → `wait services-stable`.

**If the migrate step failed, stop.** Services may already be running new code
against an old schema. Roll back (§6) rather than pushing forward.

```bash
# Read the migrate task's own logs — it is a separate log stream.
aws logs tail "/ecs/$NAME/api" --since 30m --filter-pattern "entrypoint"
```

Three migration traps specific to this repo:

- **The migration history does not replay from scratch.** `20260713020000_multi_currency_billing` ALTERs `plan_price`, created only by the later-stamped `20260726000000_plan_pricing`. Already-migrated databases are fine. **Never fix this by reordering migration folders** — that breaks the checksum every migrated environment has recorded, including production. A genuinely fresh database must be built with `prisma db push`, not `migrate deploy`.
- **A new RLS file must be registered** in `apps/api/docker-entrypoint.sh` via `apply_rls <file> <last-policy-name>`. Miss it and the table ships **with no tenant isolation** — a SEV-1 waiting to happen. The RLS coverage meta-test catches this in CI; do not merge past it.
- **New permissions need the seed to re-run.** Otherwise the new endpoint 403s for everyone, including super_admin, and looks like a broken deploy.

**The edge caches two paths, and only those:** `/_next/static/*` and `/_img/*`
(CloudFront, `Managed-CachingOptimized`, up to a year). Both are named by a hash
of their content, so a deploy or a rollback is a NEW url and needs **no
invalidation** — an old page keeps getting its old chunks, which is what lets a
rolling deploy finish without broken pages. Every page and API call is still
uncached. Invalidate only if a file was replaced under the SAME name, which the
build never does:

```bash
aws cloudfront create-invalidation --distribution-id <id> --paths '/_img/*' '/_next/static/*'
```

### 5.6 Payments not landing

Money problems are SEV-2 and parents notice within minutes.

**First, is the rail even switched on?** The platform has an operator-owned
payment switchboard (`/operator/pricing` → Payment channels). A disabled rail
answers a payer with "… is coming soon" — a 503, not a 500 — so a sudden wave
of those is a configuration change, not an outage.

```bash
# What the platform will currently START a charge on.
curl -s "$APP_URL/api/sms/operator/payment-channels" -H "Authorization: Bearer <super_admin>"
# Who changed it, and whether they were warned it would strand a school:
#   SELECT * FROM audit_log WHERE action = 'operator.payment_channels.update'
#   ORDER BY "createdAt" DESC LIMIT 5;
```

A school whose billing currency no rail can settle cannot take money at all.
The PUT refuses that and names the schools; it can be forced, and the audit
entry records `forced: true` when it was. Paystack settles NGN/GHS/ZAR/KES/USD
only — a school in any other currency needs mobile money enabled.

**Switching a rail off never stops money already taken from landing.** The gate
is on STARTING a payment; webhooks, verify-on-return and both reconciliation
sweeps keep settling every channel. If a payment made before the change has not
landed, it is a webhook problem — carry on below.

**The gateway almost never loses a payment — the webhook does.** There is a
designed recovery path; use it before touching the ledger by hand.

**Start from the invoice.** Its "Online payment attempts" card shows every
card checkout opened on it (recorded BEFORE the gateway was asked): who, how
much, and whether money arrived, is awaited, was abandoned or could not start.
No attempt at all means the payer never got a checkout from us.

```bash
# 0. The attempt, by invoice — its reference is shared by the webhook event, the
#    payment and the receipt (one id end to end).
#    SELECT reference, status, "failureReason", "createdAt" FROM payment_attempt
#     WHERE "invoiceId" = '<invoice-id>' ORDER BY "createdAt" DESC;
#    Not a bill? A subscription, prepayment, credit bundle or admission-form
#    fee has its checkout here too, by what it paid for (`purpose`,
#    `subjectKey`: "ADDON:<module>", a pupil id, a bundle id, an application id):
#    SELECT reference, purpose, "subjectKey", status, "failureReason", "createdAt"
#      FROM payment_attempt WHERE reference = '<gateway-ref>';
#    SUCCEEDED means the money arrived and was applied; PENDING past its
#    expiresAt was abandoned; FAILED says what the provider answered.

# 0b. Where the money WENT. An invoice's "paid" is the sum of its allocations
#     (stage 5), not of the payments that name it — one payment can be spread
#     over several invoices. Both sides:
#    SELECT a."paymentId", a."amountMinor", a."reversesId", a.reason, a."createdAt"
#      FROM payment_allocation a WHERE a."invoiceId" = '<invoice-id>' ORDER BY a."createdAt";
#    A posted payment with no allocation cannot exist (a deferred trigger
#    refuses the commit), so "paid but not showing" is never a missing row here.

# 1. Was the webhook received, and what became of it? gateway_event records
#    every VERIFIED card webhook BEFORE dispatch, with its outcome:
#    PROCESSED, FAILED (with the reason), or stuck in PROCESSING (the process
#    died). Absence means it never arrived.
#    SELECT status, "attemptCount", "failureReason" FROM gateway_event WHERE reference = '<gateway-ref>';
#    A FAILED or stuck one: /operator/gateway-events → Replay. It runs the
#    webhook's own dispatcher; settlement is idempotent, so it cannot double-post.

# 2. Reconcile — lists the gateway's settled charges over a 3-day window and
#    posts anything missing from the ledger. Idempotent; safe to re-run.
curl -X POST "$APP_URL/api/fees/reconciliation/run" -H "Authorization: Bearer <super_admin>"
```

| Symptom | Cause | Action |
|---|---|---|
| Paid, invoice unchanged, event FAILED in the webhook inbox | Dispatch threw (database blip, a bug) | Read the reason; fix if it is ours; **Replay** at `/operator/gateway-events` |
| Paid, invoice unchanged, no event at all | Webhook lost | Run reconciliation ↑ |
| "A payment for this invoice is already being started" (409) | A second click while the first checkout was opening | Not a bug — wait a moment; the next click hands back the same checkout |
| Paid twice, credited once | **Correct** — idempotent on gateway reference | Explain; refund the duplicate |
| Bank transfer unallocated | No open invoice | Landed as student CREDIT; finance notified |
| Payment stuck pending | At or above the SCHOOL's own approval threshold, a second approver is required | Not a bug — see below |
| Subscription paid, modules off | Entitlement cache (**ten minutes**) or invalidation didn't fan out | A write through the app invalidates immediately; wait up to 10 min only if the plan was changed DIRECTLY in the database. If neither, check Redis pub/sub |
| "… is coming soon" at checkout | That rail is switched OFF in the switchboard | Intentional unless it isn't — check the audit ↑ |
| One school cannot pay at all, others fine | No enabled rail settles their currency | Enable a rail that covers them (mobile money for most non-Paystack currencies) |
| Paystack paid, never posted; API log says `NO VALID SEAL` (sweep result `unverified > 0`) | The charge's metadata was not written by us — a forged checkout opened with the public key — OR the checkout was opened before sealing was deployed | Look the reference up on the Paystack dashboard. Genuine (our reference format, amount matches the bill, opened before the deploy): record it by hand from the invoice page. Otherwise it is an attempt to credit an invoice it did not pay for — refund it and treat as a §5.11 security incident |
| School says "we changed our bank account but payments still go to the old one" | A settlement change is a **request** (`MONEY_CONTROL_CHANGE`) until a DIFFERENT fee approver approves it | Point them at Approvals; the settlement card shows the pending change. If the approval itself failed, the bank rejected the account — the approver saw why and nothing changed |
| A fee approver reports a settlement or threshold change they did not expect | Every request and every applied change notifies all fee approvers | Treat as §5.11 until explained: `SELECT * FROM audit_log WHERE action LIKE 'fee.money_control.%' OR action = 'fee.settlement.set' ORDER BY "createdAt" DESC` — reject the request under Approvals if it is still pending |
| Settlement refused, finance alerted "amount does not match the charge" | Declared credit larger than the money taken (`amount_exceeds_charge`) | Never post it as declared. Check what the gateway actually took; refund or record that figure by hand |

**"Payment stuck pending" — the threshold is per school, and an unset one means
EVERY payment.** `school.paymentApprovalThresholdMinor` is the figure. When it is
null the resolver falls back to ₦50,000 **only for a school on the platform's own
currency**; for any other currency it returns **0**, so every payment is held for
a second signature until the school states its figure. That is deliberate — a
control that relaxes when unset has stopped protecting — but it means a newly
onboarded foreign-currency school can look "stuck" on everything. The fix is for
them to set the figure on the money-policy card under Fees → Reports, not to
raise it centrally. There is no FX rate in this platform and nothing converts
the naira default on their behalf.

#### Mobile money: the rail that does not retry

Card gateways retry a failed webhook for days. **M-Pesa, MTN MoMo and Airtel do
not** — the callback is unsigned, delivered once, best-effort, and it is the only
thing that says the payment succeeded. Lose one and the payer has been debited
while the invoice stays open for ever, with nothing in `gateway_event` to find,
because that log records verified webhooks and this one never arrived.

There is a separate recovery sweep for exactly this, running **hourly** rather
than daily:

```bash
# Asks each rail for the status of every still-pending intent.
curl -X POST "$APP_URL/api/payments/mobile-money/recovery/run" \
  -H "Authorization: Bearer <fee.reconcile.run holder>"
```

```sql
-- Intents that never resolved. We write MobileMoneyIntent BEFORE the prompt
-- goes out and settle from OUR figure, so this is the authoritative list of
-- who was asked to pay and what we asked them for.
SELECT provider, status, count(*), min("createdAt")
FROM mobile_money_intent GROUP BY 1, 2 ORDER BY 1, 2;
```

Read the states exactly: **PENDING means ask again** — never settle it and never
fail it. Past three days an intent becomes **EXPIRED, not FAILED**, because money
may still have moved and only the rail can say. Expiry runs before the rail check,
so intents on a decommissioned rail still close. One rail being down does not
stall the others.

#### A card refund "stuck" With the card provider (finance stage 7a)

A card refund is PROCESSING from the moment it is sent until Paystack says
`processed` or `failed`, and Paystack can take days. An answer that never
arrived (a timeout) is deliberately **not** a failure: the request may have
been taken. The hourly `fees.refundRecovery` sweep asks Paystack about each one:
by its refund id, or, when the answer to the send was lost, by finding our
refund number in the `merchant_note`. After 30 minutes with no record anywhere,
it is marked FAILED and can be sent again.

**Never let anyone pay a PROCESSING card refund by hand** — that is how a family
is refunded twice. Ask the provider instead:

```bash
curl -X POST "$APP_URL/api/fees/refunds/recovery/run" \
  -H "Authorization: Bearer <fee.reconcile.run holder>"
```

```sql
SELECT "schoolId", number, "amountMinor", currency, "providerRefundId", "providerStatus", "processingStartedAt", attempts
FROM refund_request WHERE status = 'PROCESSING' ORDER BY "processingStartedAt";
```

A refund the sweep cannot settle shows in the jobs console as `errors` or
`backlog`, never as a clean run.

#### Held settlements, and switching the settlement pull on (finance stage 7c)

The daily `fees.settlementSync` pull is OFF until `PAYSTACK_SETTLEMENT_SYNC=on`.
Paystack's settlement API has never been exercised here, and a sandbox never
settles, so the rehearsal runs against the LIVE account in **dry-run**: it reads,
attributes and matches everything, and writes nothing and tells nobody.

**Switching it on — the procedure:**
1. **Before anything:** every live school's settlement account is applied, not
   waiting — `SELECT "schoolId", status FROM school_settlement_account WHERE
   status IN ('PENDING','FAILED');` returns nothing (or each row is explained);
   the API runs the LIVE key; the API has a privileged URL
   (`DATABASE_MIGRATE_URL`/`DATABASE_RETENTION_URL`) — the pull reads across
   schools. **In the cloud Terraform today the API task carries NO privileged
   URL** (by design: those credentials live only on the isolated retention
   task), so the pull answers "No privileged database client" there until that
   decision is revisited. Check the run's `disabled` reason before anything else.
2. **Dry run:** set `PAYSTACK_SETTLEMENT_SYNC=dry-run` (cloud: the Terraform
   variable `paystack_settlement_sync`; local: `infrastructure/.env`) and roll the API tasks.
   On /operator/jobs press **Run now** on "Paystack settlements pulled" (3 days),
   or `POST /api/fees/settlements/sync/run?days=14` for a longer look. The result
   reads `DRY RUN — nothing written, nobody told. Would have: …` and lists each
   settlement as RECORD or HOLD, with the school, its charges, how they would
   match, and whether the reported total is GROSS or NET of fees.
3. **Compare with the Paystack dashboard → Settlements**, settlement by
   settlement: the same ids; each recorded for the school whose subaccount it
   was paid to; `total is` the SAME answer every time (write down which); nearly
   every charge MATCHED; every HOLD explained. A `total is NEITHER`, or a school
   you cannot account for, is a stop — report it to engineering, do not switch on.
4. **Leave it in dry-run for two or three days.** The scheduled 05:40 run
   rehearses too, and its line on /operator/jobs says DRY RUN.
5. **Switch on:** `PAYSTACK_SETTLEMENT_SYNC=on` (`paystack_settlement_sync = "on"`), roll the tasks, press Run now
   once (the default 3-day window). Backfill further with `?days=` (up to 90) —
   idempotent, so an overlap records nothing twice. Watch /fees/reconciliation
   for the cases it opens, and Operator → Held settlements.
6. **Switching off** (unset it) stops the pull and undoes nothing: what was
   recorded is the record, and its cases stay the schools' to work.

A settlement is HELD — recorded for no school — when a charge in it belongs to a
different school than the one it was paid to (`FOREIGN_LINES`), when it was paid
to a subaccount that is no school's (`UNKNOWN_SUBACCOUNT`), or when its currencies
are mixed (`MIXED_CURRENCY`). The owners are alerted. Review it under Operator →
Held settlements; once the cause is fixed (a subaccount re-mapped, a mis-filed
charge explained), resolve it with a note and the next pull tries again.

```sql
SELECT reason, "providerSettlementId", "schoolId", detail, "createdAt"
FROM settlement_hold WHERE "resolvedAt" IS NULL ORDER BY "createdAt";
```

A settlement whose charges could not all be read is NOT held: it counts in the
run's `failed` and is retried next run.

A settlement that IS recorded opens a reconciliation case (`reconciliation_case`,
finance 7d) for every charge the books do not explain. Those are the SCHOOL's to
work, under Fees → Reconciliation — not the operator's. A school asking why a
case will not close: a closed case never changes (a trigger refuses it); one
whose write-off is awaiting approval cannot be closed round the approver; and a
case the books now explain closes when its settlement is matched again.

```sql
SELECT status, type, count(*), min("createdAt") AS oldest
FROM reconciliation_case WHERE "schoolId" = '<school>' GROUP BY 1, 2 ORDER BY 1, 2;
```

**Before suspecting the code, check the rail was ever switched on properly.** No
provider sandbox has been exercised end to end — the adapters are pinned against
each provider's published contract, which is necessary but not sufficient. A
school going live on a new rail should have that provider's sandbox run first.

**Never hand-edit the ledger.** `InvoiceSettlementService` is the single
idempotent posting path; a manual row bypasses the audit trail and the
idempotency key, and you will double-post under retry.

Also check **disputes** — they carry gateway deadlines and are lost by default if
unanswered.

#### An invoice's status disagrees with its money

**Symptom:** a family is chased for a bill they paid, or a bill reads PAID while
the school's receivables still show it owed, or the nightly owner email
"N invoices disagree with their payments".

An invoice's status is a LABEL derived from its POSTED payments (refunds
subtract; pending never counts). Every app writer applies the one rule,
`invoiceStatusForNet`; nothing in the database enforces it. So a label goes
wrong only when a payment row changes behind the app's back: a direct SQL
DELETE or UPDATE, which the app role cannot do (only the superuser and the
migrate role can). The first one found was a probe cleanup deleting scholarship
payments on a dev database, which left their invoices PAID.

1. **See them.** `/operator/ledger-integrity`: every mismatch on the platform,
   worst first. "Marked paid, still owed" has stopped reminders. "Marked open,
   already settled" may be chasing a family who paid.
2. **Find how it happened before correcting it.** The app audits its own
   writes, so look for the GAP:
   ```sql
   -- App actions on the invoice; a status change with no matching row here
   -- came from outside the app.
   SELECT action, "createdAt", metadata FROM audit_log
    WHERE "entityId" = '<invoiceId>' OR metadata::text LIKE '%<invoiceId>%'
    ORDER BY "createdAt";
   ```
   In production the database audit log (pgaudit on the privileged roles, see
   PRODUCTION_DEPLOYMENT §8) names the session that made the change.
3. **Correct the label.** "Correct status" on the row (step-up) sets the status
   the ledger supports. It moves NO money and touches no payment. It is audited
   in both the operator's and the school's trail, and tells the school's finance
   staff. If the PAYMENT itself is what is missing (a deleted receipt), correct
   the label first so the family is not misled, then have the school re-record
   the payment through the normal, audited path.
4. **Re-run the check** (button on the same page, or wait for 04:40) and confirm
   the row is gone.

#### A fee schedule's invoice generation failed or stopped half way

Publishing a fee schedule (`/fees/schedules/<id>`) bills pupils in chunks, each
its own transaction, and records a **generation run** on the schedule page:
billed / not billed / failed, with every pupil not billed named and why.

- **It is always safe to run it again** ("Bill anyone not yet billed"). At most
  one live invoice per pupil per schedule is a database constraint
  (`invoice_schedule_lineage_student_live_key`), so a repeat bills only who is
  missing. Do NOT raise the missing bills by hand first — that is how a family
  gets two.
- **"being generated right now"** refuses a second run while one is RUNNING. A
  run whose process died is treated as stale after 10 minutes without progress;
  the next run marks it FAILED ("Interrupted") and finishes the job.
- **`failed` > 0** names the chunk's error per pupil (commonly a busy pool — 503
  — on a very large school). Run it again once the load has passed.
- A pupil listed as **"their invoice from this version was cancelled"** is not
  re-billed on purpose: cancelling was a decision. Raise their bill by hand, or
  publish a new version of the schedule, which may bill them.
- To check from SQL (as the app role, inside the tenant):
  `SELECT status, created, skipped, failed, error FROM fee_generation_run WHERE "scheduleId" = '<id>' ORDER BY "startedAt" DESC;`

#### Money that arrived and could not be placed

**Every delivery that cannot be placed now waits FAILED in the webhook inbox**
(`/operator/gateway-events`), with the reason — it used to be logged and
answered as a success, so the inbox said PROCESSED and the money had no row
anywhere. The provider also keeps retrying a FAILED delivery for a while; that is
harmless (settlement is idempotent on the reference). Three reasons to know:

| Reason in the inbox | What happened | Action |
|---|---|---|
| `customer … is not any pupil's dedicated account` | A transfer to a dedicated (NUBAN) account whose customer code no pupil holds — an account created in another environment, or a customer outside this platform on the same Paystack account | Find the payer on the Paystack dashboard by the customer code. If it IS one of our pupils, the mapping is missing: provision their account (it is idempotent) or correct the row, then **Replay**. If it is not ours, refund it from the dashboard and leave the event FAILED with a note in the incident log |
| `the privileged database is unavailable` | The webhook could not map the account (no `DATABASE_MIGRATE_URL`/`DATABASE_RETENTION_URL`) | A configuration fault: fix the URL; the provider's retry, or a Replay, places it |
| `no school can be resolved for reference …` / `no schoolId metadata on charge …` | A chargeback on a charge no school's ledger holds (possibly payer-written metadata — finding F3) | Never file it against a school by hand on the metadata alone. Look the charge up on the provider; if it is a genuine platform charge (a subscription), handle it as platform revenue; if not, treat it as §5.11 |

A transfer that DOES map to a pupil but finds no open bill is not unplaced: it
lands on the pupil's **credit** and finance is told (the table above).

#### A school's settlement account: approved, but not applied

A change of settlement bank is two-person (`MONEY_CONTROL_CHANGE`). The
approval only RECORDS it (`school_settlement_account`, status PENDING); it is
applied to Paystack after the approval commits — the school's existing
subaccount is UPDATED in place (same code), or a first one is CREATED carrying
the change id in its metadata. Until it lands, payments keep settling to the
previous account, and the school's settlement card says so.
- **FAILED** = the provider did not answer (or the earlier attempt's answer was
  lost). Retried hourly by `fees.settlementAccountApply`; the school's card has
  **Retry now**; the operator jobs console has Run now. A retry after a lost
  answer LOOKS for the subaccount by change id first, so it never makes a second.
- **REJECTED** = Paystack's definite no (`lastError` says why). Terminal, the
  number is cleared, nothing changed: the school asks again with the right details.
- Every code a school has had stays in the table, so the settlement pull maps a
  late settlement under an OLD code back to the school instead of holding it.
```sql
SELECT status, "accountLast4", "subaccountCode", "applyAttempts", "lastError", "createdAt"
  FROM school_settlement_account WHERE "schoolId" = '<school>' ORDER BY "createdAt" DESC;
```

#### Money the platform is holding for a school, and paying it over

A school's money lands in the PLATFORM's account whenever it could not be split
to the school's own: a bill paid before the school registered a bank, any USD
card payment (Stripe never splits), a transfer into a pupil's dedicated account
made with no split, an old prepayment (opened with no split before the routing
rule), or an admission form fee taken while the school had no bank. Every one
is owed to the school, per currency, and shows:
- to the school, as an amber notice on its settlement card (/fees/reports),
  broken down by kind ("2 bill payments and 1 admission form fee");
- to the operator, on /operator/tenants in the school's row, with
  **Record a payout** per currency.

**To pay it over:** make the bank transfer FIRST, then Record a payout with the
bank's reference. It moves no money — it records that you did, discharges every
held bill payment AND receipt in that currency in one transaction, and the
school's balance falls to zero. A second press finds nothing. A debt already
settled by hand before this existed is discharged the same way: record a payout
naming the transfer that settled it.

```sql
-- What is owed, by kind (bill payments are `payment`, everything else a receipt).
SELECT i.currency, 'INVOICE_PAYMENT' AS kind, count(*), sum(p."amountMinor")
  FROM payment p JOIN invoice i ON i.id = p."invoiceId"
 WHERE p."schoolId" = '<school>' AND p."settledToPlatform" AND p.status = 'POSTED' AND p.kind = 'PAYMENT' AND p."platformReleaseId" IS NULL
 GROUP BY 1
UNION ALL
SELECT currency, source, count(*), sum("amountMinor")
  FROM platform_held_receipt WHERE "schoolId" = '<school>' AND "platformReleaseId" IS NULL
 GROUP BY 1, 2;
```

The receipts were BACKFILLED only where the code makes them certain (every old
prepayment and dedicated-account transfer had no split; a form fee where the
checkout says so, or the school has never had a bank). A form fee paid at a
school that HAS a bank, with no checkout record, was not guessed at — check it
against the Paystack dashboard if a school asks.

#### Reconciliation: when the settlements do not agree with the books

A **settlement** is what the provider actually paid the school's bank, less its
fees — imported from a file on `/fees/settlements` (the platform's template), or
pulled from Paystack each morning by `fees.settlementSync` when
`PAYSTACK_SETTLEMENT_SYNC=on` (it is OFF by default; the sandbox never settles,
so the first check is `=dry-run` against the live account — see "switching the
settlement pull on" above).

- **An import refused** names every bad line and imports nothing; importing the
  same file again does nothing (SHA-256), and a settlement already held is
  skipped. Fix the lines and import again.
- **A pulled settlement HELD** (`/operator/settlement-holds`) contains a charge
  that is not this school's, an unknown subaccount, or mixed currencies. It is
  shown to no school until the operator reviews it — never "fix" it by moving
  lines between schools.
- **Every exception line opens a numbered case** (`RC-…`) on
  `/fees/reconciliation`, in the same transaction: an AMOUNT MISMATCH (the gap is
  shown), NOT POSTED (still awaiting approval, or rejected), CURRENCY MISMATCH,
  OTHER (a credit purchase or form fee), DUPLICATE (settled twice) or UNMATCHED
  (not one of ours). When the books catch up — a payment approved, a missing one
  recovered by reconciliation — **Match again** on the settlement closes what the
  ledger now explains.
- A case is owned only by someone still on staff holding `fee.reconcile.manage`,
  closed by a person saying what it was, and **written off** only by a DIFFERENT
  fee approver (`RECON_WRITE_OFF`). A case about money the school has NOT
  received (UNSETTLED, or an AMOUNT MISMATCH settled short —
  `reconCaseIsShortfall`) is not closed by one person either: it goes through
  the same request carrying the resolution, because closing it says the missing
  money is accounted for. Likewise a settlement FILE (CSV) that covers such a
  payment does not close its UNSETTLED case: the import raises ONE
  `RECON_SETTLEMENT_CONFIRM` request for its cases (linked via
  `writeOffRequestId`) for a different fee approver; only a settlement the
  PROVIDER reports (the pull) closes them by itself. A forged file is the risk
  this closes. **A write-off moves no money** — it records
  the decision; the books are corrected on the payment itself.
- The dashboard ages open cases per currency, and its figures are never
  narrowed by the list's filter. "Card payments not yet settled" lists money
  that should have reached the bank and has not: check the provider's settlement
  schedule before anything else.
- The jobs console shows `fees.settlementSync` with `failed`/`backlog` like
  every sweep; a school that failed is named in the log.

### 5.7 Nobody can log in

Work outward from the smallest scope:

| Scope | Likely cause | Fix |
|---|---|---|
| One user | Every 3rd failed attempt (password, 2FA code, step-up, change-password) locks for 15 / 30 / 60 min; the **10th** locks until cleared (`apps/api/src/auth/lockout.ts`) | A temporary lock lifts itself — tell them to wait. A permanent one: the owner completes **Forgot password** (that clears the lock), or the operator unlocks from the console. A super_admin's lock is always 15 min, never permanent. |
| One user, "password expired" | 30-day rotation | They reset it; working as designed |
| All staff at one school | `requireStaffMfa` on, nobody enrolled | Non-blocking by design — they're held on /account |
| Everyone, everywhere | `AUTH_SECRET` changed / unreadable | Check the secret; `AUTH_SECRET_PREVIOUS` exists for rotation |
| Everyone, 502s | Session cookie oversized | Budget is 3 KB; smoke test enforces it |
| One school entirely | School `DISABLED` by the operator | Intentional — verify before re-enabling |

**If you locked yourself out as the only super_admin**, `PLATFORM_OWNER_PASSWORD`
plus a re-run of the seed rewrites `owner@sms.platform`'s password. That is the
documented recovery path (see CLAUDE.md). In AWS: set `platform_owner_password`,
`terraform apply`, run the migrate task once (or the next deploy runs it), sign
in and change the password — then **clear the variable and apply again**, or
every later release resets the password to it (PRODUCTION_DEPLOYMENT Step 5).

### 5.8 A scheduled job didn't run

EventBridge Scheduler runs the retention task daily at **02:30 UTC**
(`retention.tf`). Dunning, HR reminders, late fees, overdue reminders and
reconciliation run as BullMQ jobs inside the API.

```bash
aws scheduler get-schedule --name "$NAME-retention" --query '{state:State,expr:ScheduleExpression}'
aws ecs list-tasks --cluster "$CLUSTER" --family "$NAME-retention" --desired-status STOPPED
```

**Every scheduled job runs on the WORKER, not the API.** Since the privileged
worker (`apps/api/src/worker.ts`, `infrastructure/terraform/worker.tf`, compose
service `worker`), the API runs NO queue at all and holds NO privileged URL — so
"a sweep did not run" means first: is the worker up?

```bash
docker compose ps worker && docker compose logs --tail 50 worker      # local
aws ecs describe-services --cluster "$CLUSTER" --services "$NAME-worker" \
  --query 'services[0].{running:runningCount,desired:desiredCount,events:events[:3]}'
```

The worker REFUSES TO START without `DATABASE_MIGRATE_URL`/`DATABASE_RETENTION_URL`,
and refuses when an operation the API may send has no provider — a crash loop
with `[worker] FATAL:` names which. A healthy one logs `Privileged worker up:
every queue, and N privileged operations.`

**With the worker down, the API does not do the work itself.** Every privileged
operation an operator presses (provisioning, payouts, the operator console's
reads, a manual "Run now") answers **503 "The platform's back office did not
answer in time. It may still finish — refresh before trying again."** after 30 s
(10 min for a sweep). That message is honest: a job already picked up may still
complete, so CHECK before pressing again. Failures the worker could not answer
are logged as `privileged op <name> failed: …`; a 4xx refusal is an answer and
is not logged.

**Deploying:** the worker is rolled out FIRST and waited for (deploy.yml). A new
API sends operations by NAME; an old worker answers an unknown name with a 503,
so never roll the API ahead of the worker by hand.

**Then a missing privileged URL** on the worker: retention, dunning, the fee
sweeps and HR reminders all need `DATABASE_RETENTION_URL` (falling back to
`DATABASE_MIGRATE_URL`) because the app role deliberately has no DELETE on
telemetry tables and cannot read across tenants.

**They no longer fail silently — grep for it.** Each of these logs a SKIPPED
line naming the reason, so an unconfigured environment is distinguishable from a
quiet night:

```bash
docker compose logs worker | grep -iE "SKIPPED|no privileged DB"
# e.g. "Late-fee sweep SKIPPED (no privileged DB) — this is not a sweep that
#       found nothing overdue."
```

A sweep reporting `schools=0` with no SKIPPED line genuinely found nothing.

**The attendance rollup** (`attendance.rollup`, nightly 03:20, `ATTENDANCE_ROLLUP_CRON`)
joined this list in August 2026 and needs the same privileged URL. It is the one
sweep whose absence shows up as a SLOW PAGE rather than a missing action: only
ENDED terms are rolled up and the work is idempotent, so a missed night costs
nothing except that the attendance overview takes the live path again (measured
at 452 ms against 32 ms on one term of 31 classes). If a school reports that
page getting slower, check this job before looking at the database.

**The stale-game sweep** (`game.staleSweep`, hourly at :37, `STALE_GAME_CRON`)
joined in October 2026 and needs the same privileged URL. It closes a duel or
ring nobody started after 24 hours, a class race left in its lobby or running 24
hours after it started, and a tournament race once its tournament's `endAt` has
passed — each through the game's own end-of-game path, so a running race is
FINISHED with its results kept, never voided. A duel or ring in play whose
current turn has stood 24 hours is FORFEITED by the player whose turn it is (the
spec's own rule for a player who will not move): the duel's opponent wins; in a
ring that player is eliminated and play passes on with a fresh clock, one
stalled turn per run. League and knockout matches are left to their own sweep.
A family asking why a child "lost" a game they never finished: the audit row
`game.expire` with `to: FORFEIT` names who forfeited and when. Like the rollup, its absence shows up as a slowly
SLOWER PAGE and a cluttered list rather than a missing action: the games hub
reads only LIVE games, and without the sweep the live set grows with the
school's age. If a school reports "open duels from last term" or a race that
will not go away, check this job's `failed` and `backlog` on the jobs console.
Manual run: `POST /operator/games/stale/run` (`platform.operate`); idempotent.

**An overdue boarder with nobody to alert now RETRIES every hour** and logs
`boarder overdue but nobody to alert` each time. That repetition is deliberate —
the sweep used to mark such an exeat as handled, so the one child nobody was
told about was also the one it never looked at again. The fix is to give the
hostel a warden or the school a head warden, not to silence the line.

Every one of these also has a manual trigger endpoint — use it to catch up, they
are all idempotent. The retention sweep is the exception (it is a one-shot task,
not an endpoint) and can be run directly:

```bash
# Inside the API container / task. Purges every tenant plus the platform-wide
# streams, and prints what it removed.
node apps/api/dist/integrity/retention/retention-cli.js
```

**Reading its output:** the total now covers every stream, tenant-scoped and
platform-wide. The read-notification purge filters on `readAt`, NOT `createdAt`
— a notification created years ago but read last week is correctly kept, so
"0 purged" against old-looking data is usually right, not a bug.

### 5.9 Suspected tenant isolation breach — SEV-1

**Stop. Do not debug this casually.** This is the failure the whole architecture
exists to prevent, and it is a reportable data breach under NDPR.

1. **Preserve evidence.** Screenshot, capture `request_id`, do not clear logs.
2. **Establish whether data actually crossed**, or whether it is a display bug —
   a stale cache or a wrong label is not a breach.

   The fastest broad check is the isolation probe, which signs in as a real
   school admin and reaches for another school's records by id through the
   front door — session, BFF, guard, service scoping and RLS, in composition:

   ```
   WEB_URL=<origin> pnpm --filter @sms/web isolation:probe
   ```

   It exits non-zero on the first response that carries another school's data.
   An empty list is NOT a leak and the probe says so. Note it proves the paths
   it covers are sound — it cannot prove the one you are investigating is, so
   continue with the steps below regardless of the result.
3. **Verify RLS is still enabled** on the table in question:

```sql
SELECT relname, relrowsecurity FROM pg_class
WHERE relname = '<table>' AND relnamespace = 'public'::regnamespace;
```

4. **Prove isolation directly** — as the app role under tenant A's GUC, count
   tenant B's rows. This is exactly what `restore-drill.sh` asserts:

```sql
SET LOCAL app.current_school_id = '<school-A-uuid>';
SELECT count(*) FROM <table> WHERE "schoolId" = '<school-B-uuid>';  -- MUST be 0
```

5. If a row genuinely crossed: **SEV-1 comms**, identify every affected record
   via the audit log, and start the NDPR clock. Notify affected schools; they have
   their own obligations to parents and cannot meet them if you delay.

Most likely root causes, in order: a new table whose RLS file was never
registered in `docker-entrypoint.sh`; a privileged-client query missing its
`school_id` filter; or a cache key missing the tenant.

### 5.10 Data loss or accidental deletion

Do not improvise. **`RUNBOOK-BACKUP-RESTORE.md` is the authority** — this is a
pointer, not a substitute.

- **Postgres:** PITR to any point in the last **14 days**; AWS Backup holds
  weekly/monthly for **90/365 days**. Restore to a **new instance** and reconcile
  — never restore in place over a live database.
- **Documents (S3):** bucket versioning means deletes and overwrites are
  recoverable — **for `documents_noncurrent_retention_days` (default 7), and not
  a day longer.** That window is deliberate and is the same setting that makes
  the product's DELETIONS real (see below), so it is short. List the versions
  before promising a recovery:
  ```bash
  aws s3api list-object-versions --bucket "$DOCS_BUCKET" --prefix "<key>"
  # restore: copy the VersionId you want back over the current key
  aws s3api copy-object --bucket "$DOCS_BUCKET" --key "<key>" \
    --copy-source "$DOCS_BUCKET/<key>?versionId=<id>"
  ```
  Past the window there is **nothing to retrieve** — the object is gone, by
  design. Say so plainly rather than opening a case that cannot be closed.
- **The opposite incident — "we were asked to erase it and it is still there":**
  on a versioned bucket `DeleteObject` writes a delete marker and keeps the
  bytes, so an erasure is only complete once the lifecycle rule has expired the
  noncurrent version. Confirm the rule is actually applied before answering a
  data-subject request or a regulator:
  ```bash
  aws s3api get-bucket-lifecycle-configuration --bucket "$DOCS_BUCKET"
  # must contain the rule id `expire-noncurrent-versions`
  aws s3api list-object-versions --bucket "$DOCS_BUCKET" --prefix "<key>" \
    --query 'Versions[].{v:VersionId,when:LastModified}'
  ```
  No rule, or versions older than the window still listed, means **every
  deletion this platform has reported is a delete marker over intact bytes** —
  NDPR erasures, purged lesson recordings and declined-applicant files alike.
  That is a SEV-2 data-protection finding, not a housekeeping task: apply the
  rule, then verify the versions drain.
- **Financial and academic records are append-only by design** — invoices,
  payments, audit entries and disciplinary entries are not hard-deleted. If one
  is "missing", it was almost certainly never written. Check the audit log before
  reaching for a restore.

### 5.11 Security incident / exposed credentials

1. **Rotate first, investigate second.** Every secret lives in Secrets Manager
   (`secrets.tf`): `auth-secret`, `data-encryption-key`, the DB URLs, Paystack,
   Stripe, email and Twilio keys.
2. `AUTH_SECRET_PREVIOUS` exists so you can rotate the session secret **without
   signing everyone out** — set the old value there, the new one in `auth-secret`.
3. **`data-encryption-key` is different and dangerous.** It derives per-tenant
   keys for medical records and salaries. Rotating it without re-encrypting makes
   that data **permanently unreadable**. Plan a migration; do not rotate it in a
   panic.
4. Audit what the credential touched via `audit_log`, then work out disclosure
   obligations. **Start with the sign-ins**, which answer "when did they get in"
   and "how many accounts were tried" before you look at what was changed:

```sql
-- Authentication events. auth.login = a successful sign-in;
-- auth.login.failed / auth.mfa.failed / auth.stepup.failed /
-- auth.password.change.failed carry the running attempt count;
-- auth.account.locked is a lock (metadata.lockMinutes, or permanent:true at the
-- 10th failure, which lasts until a password reset or an operator unlock).
-- auth.login.published_credential_refused = somebody signed in with the
-- published demo password on a real deployment.
SELECT "createdAt", "actorId", action, metadata
FROM audit_log
WHERE action LIKE 'auth.%'
  AND "createdAt" > now() - interval '24 hours'
ORDER BY "createdAt" DESC;

-- Accounts under attack right now, worst first.
SELECT "actorId", count(*) AS attempts, max("createdAt") AS latest
FROM audit_log
WHERE action IN ('auth.login.failed', 'auth.account.locked')
  AND "createdAt" > now() - interval '1 hour'
GROUP BY "actorId" ORDER BY attempts DESC;
```

   An attempt against an email matching NO account is deliberately absent: there
   is no actor to attribute it to (`actorId` is a foreign key) and no tenant to
   file it under. For that, use the login rate limiter's 429s in CloudWatch and
   the WAF — not this table.

**Known precedent worth checking on any pre-existing environment:** databases
seeded before the demo-data fix contain `owner@sms.platform` with a public
password. Verify and rotate:

```sql
SELECT email, status FROM "user"
WHERE email LIKE '%@demo.school' OR email LIKE '%@sms.platform';
```

### 5.12 One school reports a problem nobody else has

Almost always configuration rather than a fault. Check in this order:

1. **Subscription status** — PAST_DUE beyond grace drops them to the entry tier,
   so modules vanish. Looks exactly like a bug.
2. **Their plan** — the module may never have been included.
3. **The user's roles** — a missing menu item is usually a missing role.
4. **Relationship scoping** — a teacher sees only their classes, a parent only
   their children. Working as designed, and the most common false report.
5. **`disabledAt` on the school**, and lockout state on the user. To see WHY an
   account locked rather than only that it did:
   `SELECT "createdAt", action, metadata FROM audit_log WHERE "actorId" = '<user-uuid>' AND action LIKE 'auth.%' ORDER BY "createdAt" DESC LIMIT 20;`

---

### 5.x "It saved, then it wasn't there" — the read replica

**Symptom.** A user saves something, the very next screen does not show it, and
it appears a moment later. Almost always the read replica, not a lost write.

**Confirm it in one request.** `GET /health` on the API reports the standby:

```json
"replica": { "replayLsn": "3/B6124E30", "lagSeconds": 0, "degraded": false, "configured": true }
```

* `configured: false` — there is no replica. Look elsewhere; this is not it.
* `degraded: true` — the standby is past `REPLICA_LAG_THRESHOLD_SECONDS` (5 by
  default) and **every** read is already going to the primary. Users are seeing
  correct data; the primary is carrying the whole load. Find out why the standby
  is behind before it becomes a capacity incident.
* `lagSeconds: 0, degraded: false` — the standby is healthy, and a user still
  reporting this needs a different explanation.

`db_replica_lag_seconds`, `db_replica_degraded` and
`db_reads_routed_total{target,reason}` carry the same facts to Prometheus. The
`reason` label matters: `replica has not replayed this user's write` is the
system working as designed and should never alert; `replica lagging` is the one
worth waking up for.

**What the application already does.** A write records the primary's WAL
position against the user; their next read compares it with the standby's replay
position and goes to the primary until the standby has caught up. This is per
user, so one person saving does not push a whole school onto the primary.
Nothing needs to be switched on during an incident, and there is nothing to
switch off afterwards — it releases itself.

**On the standby itself:**

```sql
SELECT pg_is_in_recovery(), pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn(),
       now() - pg_last_xact_replay_timestamp() AS since_last_xact;
```

// GOTCHA: `since_last_xact` is **not lag**. On an idle primary it grows without
bound while the standby is byte-for-byte identical — a quiet Sunday reads as two
hours behind. Compare `pg_last_wal_receive_lsn()` with `pg_last_wal_replay_lsn()`
instead: equal means nothing is outstanding, whatever the clock says. The
sampler computes it that way for exactly this reason.

**Common causes, in the order they are worth checking:** a long-running query on
the standby blocking replay (`max_standby_streaming_delay`); a bulk write on the
primary (an import, a fee run, a migration); network saturation between AZs;
storage throttling on the replica instance.

**Recovering the replica is a database action, not an application one.** The
application is already correct and merely more loaded, so there is no user-facing
emergency to race.

### 5.y Multi-region: there is nothing to resolve, and that is the design

The question "how do we resolve conflicting writes across regions" has one
answer here: **the platform never takes two.** There is a single writer;
replicas are physically read-only, and a write sent to one is refused by
Postgres, not merged. Conflict resolution would be code that can never run.

That is a deliberate position, not an omission. Last-write-wins on an invoice
balance is a lost payment; on an `approvals` chain it is an approval nobody
gave. This domain has ledgers, maker-checker controls and immutable audit
trails, and every one of them assumes a single total order of writes. Multi-
master would trade correctness we rely on for latency we can buy another way.

**If write latency from a distant region becomes the problem, the answer is
tenant pinning, not multi-master.** Every table already carries `school_id`, and
a school's records are only ever written by that school — the partition key is
already in the schema. Give each school a home region, route its writes there,
and keep read replicas everywhere. Two regions then never write the same row,
so there is no conflict to resolve: it is prevented by construction rather than
repaired afterwards. `school.country/timezone` already anchors a school to a
place.

Order of work, cheapest first, and stop as soon as the numbers are acceptable:

1. **Regional read replicas** (what this section describes). Reads local, writes
   cross-region. Fixes read latency, which is most of the traffic.
2. **Aurora Global Database with write forwarding.** Writes are forwarded to the
   single global writer: still one writer, still no conflicts, and no
   application change.
3. **Tenant pinning by home region.** Full write locality with conflicts
   impossible by construction. A real project — routing, migration between
   regions, and the cross-tenant surfaces (the Ultimate arena, scholarships, the
   platform registry) each need a home of their own.

Multi-master is not on that list on purpose.

---

## 6. Rollback

**Rolling back is not an admission of failure — it is the fastest path to
service.** Diagnose after the bleeding stops.

### 6.1 Automatic

Both services set `deployment_circuit_breaker { rollback = true }`. A deployment
whose tasks never pass health checks **rolls back on its own**. If you see
`rolloutState: FAILED`, the rollback already happened — your job is to find out
why, not to redeploy the same image.

### 6.2 Manual — code only

```bash
# Previous task definition revision.
PREV=$(aws ecs describe-task-definition --task-definition "$NAME-api" \
  --query 'taskDefinition.revision' --output text)
aws ecs update-service --cluster "$CLUSTER" --service "$NAME-api" \
  --task-definition "$NAME-api:$((PREV-1))" --force-new-deployment

aws ecs wait services-stable --cluster "$CLUSTER" --services "$NAME-api"
```

### 6.3 When a migration is involved — think first

**Code rolls back cleanly. Schema does not.** Before rolling back, ask whether
the old code can run against the new schema.

- **Additive migration** (new nullable column/table) — old code ignores it. Safe.
- **Destructive migration** (dropped/renamed column, tightened constraint) — old
  code will break. **Rolling back makes things worse.** Fix forward, or restore
  from PITR and accept the data loss between the restore point and now.

This is why additive-only migrations are worth the discipline: they keep
rollback available.

---

## 7. Recovery verification — prove it, don't assume it

Before declaring an incident over:

```bash
curl -sS -o /dev/null -w 'edge  %{http_code} %{time_total}s\n' "$APP_URL"
curl -sS -o /dev/null -w 'web   %{http_code} %{time_total}s\n' "$APP_URL/api/health"
# The one that matters — proves web -> API -> Postgres end to end.
curl -sS -o /dev/null -w 'chain %{http_code} %{time_total}s\n' "$APP_URL/api/public/plan-pricing"
aws cloudwatch describe-alarms --state-value ALARM --query 'MetricAlarms[].AlarmName'
```

Then check the things that fail *quietly*, which is where the second incident
usually hides:

- [ ] A real user can sign in — try each of principal, teacher, parent
- [ ] A payment posts end to end (or run reconciliation and confirm zero gaps)
- [ ] Notifications are being delivered, not just queued
- [ ] Scheduled sweeps ran, or were triggered manually to catch up
- [ ] No 5xx in the last 15 minutes: `--filter-pattern '{ $.level >= 50 }'`
- [ ] Tenant isolation intact if anything touched the schema (§5.9 step 4)

---

## 8. The post-mortem

**Write one for every SEV-1 and SEV-2, within 48 hours, while it is still
uncomfortable.** A post-mortem written a week later is fiction — everyone has
already rewritten the story to make themselves reasonable.

### 8.1 Blameless means specific, not vague

Blameless does not mean avoiding what happened. It means asking *why the system
allowed it* rather than *who did it*.

- Not: "Someone deployed a bad migration."
- But: "A destructive migration reached production because nothing in the
  pipeline distinguishes additive from destructive, and rollback is only safe for
  the former."

The first sentence produces a scolding. The second produces a CI check.

### 8.2 Template

Save as `docs/postmortems/YYYY-MM-DD-short-slug.md`.

```markdown
# Post-mortem — <short title>

- **Date:** YYYY-MM-DD
- **Severity:** SEV-n
- **Duration:** HH:MM UTC → HH:MM UTC (N minutes)
- **Author:** <name>
- **Status:** draft | reviewed | actions complete

## Impact
Who was affected, how many schools, and what they could not do. Quantify it:
"~40 schools could not record payments for 25 minutes; 12 payments were delayed
but none lost." Vague impact makes the whole document easy to ignore.

## Timeline (UTC)
| Time | Event |
|---|---|
| 09:14 | Deploy of `abc1234` completed |
| 09:19 | `-alb-target-5xx` alarm fired |
| 09:22 | Acknowledged; began triage |
| 09:31 | Rolled back to previous task definition |
| 09:36 | Alarms cleared; service confirmed restored |

Include **detection time** and **time to first comms** — those are usually the
biggest wins available.

## Root cause
The actual mechanism, not the trigger. Keep asking "why does that happen?" until
you reach something you can change. Stop at a system property, not a person.

## What went well
Genuinely list this. If the circuit breaker saved you, that is evidence the
investment paid off — and evidence for making the next one.

## What went badly
Where you were slow, blind, or lucky. **"We got lucky" belongs here** — luck is
not a control.

## Where we got lucky
Separate heading, because it is the most valuable section and the easiest to skip.
"Only 3 schools were mid-payment; at 14:00 on a fee deadline this would have been
40."

## Action items
| Action | Type | Owner | Due | Status |
|---|---|---|---|---|
| Add CI check flagging destructive migrations | prevent | | | |
| Alarm on migrate-task failure | detect | | | |
| Document rollback-with-migration in this runbook | mitigate | | | |

Every action is **prevent**, **detect** or **mitigate**. If you have no *detect*
item, ask why you found out from a user rather than an alarm.
```

### 8.3 Rules that keep post-mortems honest

- **Action items need an owner and a date**, or they are decoration.
- **Cap them at three to five.** Twenty actions means zero actions.
- **At least one must be shippable this week.** Momentum matters more than
  completeness.
- **Review the previous post-mortem's actions when writing a new one.** Repeat
  incidents are almost always unfinished action items.
- **Feed fixes back into this runbook** in the same PR as the code fix. A runbook
  that lags reality is worse than none, because it is trusted.

### 8.4 Do schools get told?

| Severity | Tell them | Contents |
|---|---|---|
| SEV-1 | **Always**, within 24h of resolution | What happened, whether their data was affected, what you changed |
| SEV-2 | If they noticed or asked | Plain summary, no internals |
| SEV-3/4 | Only the reporter | "Fixed, thanks for reporting" |

Never send them the internal post-mortem — it contains architecture detail and
blunt self-assessment. Write a short separate note. **If minors' data was
involved, that note may have legal weight: get the facts settled before sending.**

---

## 9. Preventing the next one

The controls already in place, so you know what you are relying on:

| Control | Where | Catches |
|---|---|---|
| Deployment circuit breaker + auto-rollback | `ecs.tf` | Bad releases that fail health checks |
| RLS coverage meta-test | `apps/api/test/rls.e2e-spec.ts` | A new tenant table with no isolation test |
| Pricing consistency test | `apps/web/lib/__tests__/` | Owner-facing docs drifting from real pricing |
| Route smoke, every role × every route | `pnpm --filter @sms/web smoke:routes` | SSR 500s that unit tests miss |
| Cross-tenant isolation probe | `pnpm --filter @sms/web isolation:probe` | A school reaching another school's records BY ID through the real front door |
| Family-scope probe | `pnpm --filter @sms/web probe:family` | One parent or pupil reaching another family's child |
| Permission matrix | `pnpm --filter @sms/web probe:permissions` | A role served rows from an endpoint whose permission it lacks |
| No request is a 500 | `pnpm --filter @sms/web probe:no-500` | A route that answers 5xx to an ordinary request, a hostile query string, or a malformed id |
| No response carries a secret | `pnpm --filter @sms/web probe:no-secrets` | A response body carrying field-encrypted ciphertext (`enc:v1:`) or credential material, to any of the 17 roles |
| Page render timings | `SMOKE_ROLES=... pnpm --filter @sms/web probe:page-timings` | A page that renders but is SLOW — the route smoke proves it answers, this proves how fast, and it must be run against a school with HISTORY |
| Restore drill | `infrastructure/scripts/restore-drill.sh` | Backups that don't actually restore |
| Fail-closed demo seeding | `packages/db/prisma/seed.ts` | Demo credentials reaching production |
| 12 CloudWatch alarms → SNS | `alarms.tf` | Infrastructure symptoms |
| WAF managed rules + rate limit | `waf.tf` | Common attack traffic |

**The five probes need a RUNNING STACK and are not in CI.** They sign in through
the real front door, so nothing runs them for you — run them by hand after a
release and when triaging anything that smells like a scoping or isolation
problem. Two things to know before you do:

- They default to `http://localhost`, the compose stack behind nginx. Point them
  elsewhere with `WEB_URL=`; a dev server is `http://localhost:3000`. If nothing
  answers they now say so and name the variable, rather than only
  `PROBE ERROR: fetch failed`.
- `POST /auth/login` is rate-limited to 10/min per IP and each probe signs in as
  several accounts, so **running two back to back fails on the limiter**, not on
  a broken stack. The message reads "could not sign in as staff to build the
  roster — is the stack up and seeded?". Wait a minute between runs. A probe may
  also report a role or route SKIPPED for the same reason; it says how many, and
  a skipped role is not a passed one.
- **A probe that could not sign in now ABORTS rather than passing.** It used to
  be possible for the isolation probe to print `ISOLATION PROBE PASSED — all 14
  probes denied` while the attacker account had no session at all: every request
  answered 401, and 401 was being counted as "refused". A 401 is not a denial —
  it means nobody asked. Both probes now stop with a non-zero exit
  (`PROBE ABORTED ... no session, so nothing was tested`) at sign-in and again
  if the session dies mid-run. If you see that, wait for the limiter and re-run;
  do not read the earlier lines as a partial pass.
- `probe:no-secrets` signs in as ALL SEVENTEEN seeded roles, so it meets the
  limiter as a matter of course rather than by accident. It waits out the window
  and retries once per role — a transient limit clears, a missing account does
  not, and only the second survives to the summary as `INCOMPLETE` with a
  non-zero exit. A full run therefore takes a couple of minutes longer than the
  others. It asks a FIELD-level question, which is the half that goes unexamined
  once row scoping is right: this repo has shipped a deny-list mapper carrying
  encrypted staff PII, and a driver correctly limited to their own 15 seat
  assignments with every child's fare on them.
- The permission matrix RETRIES a role once before giving up, which separates
  the limiter (transient) from an account that does not exist (permanent). A
  role it still cannot sign in as is reported as `INCOMPLETE ... were never
  signed in and so were not tested`, exit 3 — not `PASS`. That is how
  `junior_admin` went uncovered: its demo address was missing from a hand-kept
  list, the probe skipped it, and the skip blamed the limiter.

**Rehearse the restore drill quarterly.** A backup you have never restored is not
a backup — and an incident is the worst possible moment to discover that.
