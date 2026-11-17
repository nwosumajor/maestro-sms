# MAESTRO-SMS — Production Deployment Runbook (AWS)

**Status:** operational runbook — follow top-to-bottom for first go-live; later
sections are the recurring/incident procedures.
**Scope:** everything required to take the platform from this repository to a
live, paying-customer production environment on AWS, with probable monthly
costs and the cost levers that are safe (and unsafe) to pull.
**Companion docs:** `infrastructure/terraform/README.md` (module detail),
`docs/LEGAL_ROLLOUT.md` (compliance prerequisites), `.github/workflows/deploy.yml`
(the deploy pipeline this runbook assumes).
**Last reviewed:** 2026-07-17

---

> **Not ready for AWS yet?** Until the platform's income justifies this setup,
> it can run on ONE rented server behind Cloudflare for a fraction of the cost,
> with the same images, the same database and the same encryption key:
> `docs/RUNBOOK-SINGLE-SERVER.md`. Moving from there to the setup below is
> `docs/RUNBOOK-AWS-MIGRATION.md`.

## 0. What gets deployed (architecture recap)

All of this already exists as code in `infrastructure/terraform/` — production
is a `terraform apply` plus the procedures below, not new engineering.

```
Internet
  │
  ├── Route 53 (DNS)  ──►  CloudFront (TLS, caching, PriceClass_100)
  │                              │
  │                        WAFv2 (managed rule sets + rate limiting)
  │                              │
  │                        ALB (public subnets)
  │                         ├── /ws/*  ──► API target group (WebSockets)
  │                         └── /*     ──► Web target group (Next.js)
  │
  VPC 10.0.0.0/16 — 2 AZs, 3 subnet tiers
  ├── public:  ALB, 1× NAT Gateway
  ├── private-app: ECS Fargate services
  │      ├── web (Next.js + Auth.js, BFF)   × N tasks
  │      ├── api (NestJS, REST + /ws)       × N tasks   — NO privileged DB credential
  │      ├── worker (same image, no inbound) × worker_desired_count — every queue
  │      │       and sweep + the API's privileged operations; the ONLY long-lived
  │      │       holder of db-migrate-url (worker.tf)
  │      ├── one-off migrate task (RUN_MODE, run by CI each deploy)
  │      └── EventBridge-scheduled retention/dunning task (daily)
  └── private-data (no internet route):
         ├── RDS PostgreSQL 16 (Multi-AZ), optional read replicas + RDS Proxy
         └── ElastiCache Redis (queues, cache, pub/sub fan-out)

S3 (Document Vault, KMS-encrypted) · ECR (images) · Secrets Manager (all creds)
CloudWatch (logs/metrics/alarms) · GitHub Actions OIDC role (no long-lived keys)
```

Security posture that must survive every cost decision: the internet-facing API
holds no RLS-bypassing credential (privileged work is sent to the worker BY NAME
and the worker runs only registered operations — `apps/api/src/common/privileged-ops`),
three-layer tenant isolation (JWT → guard → Postgres RLS), least-privilege DB roles
(`major_user` app role cannot DDL; `sms_migrator` runs migrations), private
data subnets with no internet route, KMS everywhere, no secrets in code.

---

## 1. Prerequisites (gather before touching AWS)

### 1.1 Accounts & access
| Item | Detail |
|------|--------|
| AWS account | Fresh, dedicated account (or a `prod` account in an Organization). Do NOT deploy into a personal/experiments account. |
| Root account hardening | Hardware/virtual MFA on root; root used never again after setup. |
| Admin IAM identity | One admin via IAM Identity Center (SSO) or an IAM user with MFA, used only for Terraform bootstrap. |
| GitHub repository | `nwosumajor/maestro-sms` — CI deploys via OIDC; no AWS keys stored in GitHub. |
| Domain | The production domain (e.g. `maestro-sms.com`) — registered anywhere, but a **Route 53 hosted zone** for it is required (`route53_zone_id` variable). |

### 1.2 Third-party services (production credentials)
| Service | What you need | Notes |
|---------|--------------|-------|
| **Paystack** | LIVE secret key; business activation complete | Also per-school subaccounts are created by the app for split settlement — the live key must belong to the activated business. |
| **Stripe** | LIVE secret key + webhook signing secret | USD/Enterprise billing. Activate the account (KYB) before go-live. |
| **Email** (Resend or Postmark) | API key + **verified sending domain** (SPF, DKIM, DMARC DNS records) | Receipts, dunning, onboarding, set-password links all depend on this. Verify the domain days ahead — DNS propagation. |
| **Twilio** (optional at launch) | Account SID, auth token, SMS sender, WhatsApp sender | Only needed when message-credit SMS/WhatsApp channels go live; the app degrades gracefully without it. |
| **Sentry** (recommended) | DSN for the API project | Free tier is fine at launch. |

### 1.3 Compliance gates (see docs/LEGAL_ROLLOUT.md)
Do not onboard real schools before: legal docs finalized + effective,
NDPC registration filed, DPO designated, breach runbook written. Production
data of minors without these is a regulatory exposure, not a soft TODO.

---

## 2. Env/secret wiring — RESOLVED (was the pre-deploy gap)

The Terraform now wires the full application surface. Via `terraform.tfvars`
(see the updated `terraform.tfvars.example`): Stripe key + webhook secret,
email provider/key/from, Twilio SID/token/senders, Sentry DSN, log level —
all defaulting to empty = feature gracefully disabled (Stripe checkout 503s,
email logs to stdout, SMS/WhatsApp fail soft). `METRICS_TOKEN` is
**auto-generated** into Secrets Manager and injected into the API task —
`/metrics` is never open in production; your scraper reads the token from
the `sms/metrics-token` secret. `PUBLIC_WEB_URL` is derived from
`domain_name`.

Remaining optional envs are deliberate runtime tuners, settable per-task-def
if ever needed: `SENTRY_TRACES_SAMPLE_RATE`, `APP_RELEASE`,
`TENANT_RATE_LIMIT_PER_MIN`, and a cron override for EVERY scheduled job.
Each `*.scheduler.ts` reads `process.env.<NAME>_CRON` and falls back to a
`DEFAULT_<NAME>_CRON` constant beside the job — `grep -rn "_CRON ??"
apps/api/src` lists them all with their defaults, which is the list (a list
typed here named four of thirty). The finance ones: `FEE_RECONCILE_CRON`,
`FEE_LATE_FEE_CRON`, `FEE_REMINDER_SWEEP_CRON`, `FEE_DUE_SOON_CRON`,
`REFUND_RECOVERY_CRON`, `SETTLEMENT_APPLY_CRON`, `SETTLEMENT_SYNC_CRON` (the last
does nothing while `PAYSTACK_SETTLEMENT_SYNC` is unset, and writes nothing while it
is `dry-run` — rehearse with that first, per the incident runbook).

Note the two-step Stripe dance: the webhook signing secret only exists after
you register the endpoint in the Stripe dashboard (Step 7) — first apply with
it empty, register, then set `stripe_webhook_secret` and re-apply (task defs
roll automatically).

---

## 3. Cost plan (probable monthly, USD, eu-west-1)

> Estimates at on-demand list prices, 730 h/mo, July 2026 — verify against the
> AWS Pricing Calculator before budgeting; prices drift. Naira figures at an
> illustrative ₦1,600/$ — restate at the real rate.

### 3.1 Profile A — LAUNCH (≤ 50 schools, the tfvars defaults)

2× web + 2× api Fargate tasks (0.5 vCPU / 1 GB each), `db.t4g.small`
Multi-AZ, `cache.t4g.micro`, 1 NAT, no replica/proxy.

| Component | Sizing | Est. $/mo |
|-----------|--------|-----------|
| ECS Fargate (4 tasks × 0.5 vCPU/1 GB, **ARM64/Graviton**) | 24/7 | ~58 |
| ALB | + modest LCU | ~25 |
| NAT Gateway (1) | $0.048/h + data | ~40–55 |
| RDS PostgreSQL `db.t4g.small` **Multi-AZ** | 20 GB gp3 | ~58 |
| ElastiCache `cache.t4g.micro` | 1 node | ~13 |
| CloudFront (PriceClass_100) | ≤1 TB free tier | ~0–15 |
| WAFv2 | ACL + managed rules + requests | ~12 |
| Route 53 | zone + queries | ~2 |
| S3 + KMS (2 CMKs) + ECR | early volumes | ~8 |
| Secrets Manager (~10–12 secrets) | $0.40 each | ~5 |
| CloudWatch logs/metrics/alarms | 30-day retention | ~10–20 |
| Scheduled retention/dunning task | minutes/day | ~1 |
| Alarms (~18) + Route 53 health probe | detection layer | ~3 |
| **Total** | | **~$235–275/mo (~₦375k–440k)** |

The whole compute + data tier is Graviton (ARM): Fargate tasks
(`cpu_architecture=ARM64`, images built natively on an ARM CI runner), RDS
`t4g`/`m7g`/`r7g`, ElastiCache `t4g`/`m7g` — ~20% cheaper per unit with no
user-facing difference. The free S3 gateway VPC endpoint is provisioned
(cuts NAT data charges), and ECR keeps only the last 20 images per repo
(lifecycle policy).

**The one line that is not "early volumes" is S3, once schools record lessons.**
Documents are small (a 10 MB per-file cap, mostly PDFs of a few hundred KB);
LESSON RECORDINGS are capped at 1.5 GB each and a 60-class secondary that
records every double period generates roughly **1,560 recordings a year, about
2.3 TB**. Three things bound it, and they are the levers to reach for in order:

| Lever | Where | Effect |
|---|---|---|
| Retention — footage is purged at the end of the academic session | `recordingExpiresAt` + the `lms.recordingRetention` sweep | Caps the steady state at ONE session's recordings rather than the platform's lifetime |
| Intelligent-Tiering after 30 days | `documents_recording_tiering_days` | ~40% off the cold majority, no retrieval fee |
| The per-file cap | `MAX_RECORDING_BYTES` | Bounds ONE upload; it is not the bill — the COUNT is |

At 2.3 TB held, S3 Standard is ~$53/mo before tiering and ~$35 after, so a
recording-heavy school moves this line from ~$8 to tens of dollars, not
hundreds. Egress is the one to watch instead: playback is served from presigned
S3 URLs, which **bypass CloudFront**, so every watch is billed at S3's internet
egress rate. If recordings become a heavy feature, put them behind the
distribution before buying more storage.

### 3.2 Profile B — GROWTH (~500 schools)
Upsize: api 4× (1 vCPU/2 GB), web 3×, `db.m7g.large` Multi-AZ + 1 read
replica, **RDS Proxy on** (`enable_rds_proxy=true`), `cache.t4g.small`,
storage 100 GB. **≈ $800–1,000/mo (~₦1.3m–1.6m)** — dominated by RDS
(~$420 for primary+replica) and Fargate (~$250). At this stage buy reserved
capacity (§3.4) and the real number drops toward ~$650.

### 3.3 Profile C — SCALE (~5,000 schools)
`db.r7g.xlarge` Multi-AZ + 2 replicas + Proxy, api 8–12 tasks with
auto-scaling, `cache.m7g.large`, 500 GB+, higher log/WAF volumes.
**≈ $2,800–3,800/mo (~₦4.5m–6m).** At ~₦20k+/school/mo revenue, infra is
<0.5% of revenue — the architecture's shared-tenancy economics doing its job.

### 3.4 Cost levers that are SAFE (no user-facing consequence)
1. **Compute Savings Plan** (1-yr, no-upfront) on Fargate: ~20% off compute.
   Buy after one month of observed steady-state, sized to the floor usage.
2. **RDS Reserved Instance** (1-yr, no-upfront) once the instance class is
   stable: ~30–35% off the biggest line item.
3. **VPC endpoints:** the free S3 *gateway* endpoint is already provisioned
   (`network.tf`). Interface endpoints (ECR/Logs/Secrets) cost ~$7.30/mo
   *each* in fixed hourly charges — only net-positive once NAT data through
   them exceeds that; revisit at the Growth profile, not before.
4. **Log discipline:** 30-day CloudWatch retention (already the default
   posture), `LOG_LEVEL=info`, `/metrics` + `/health` scrapes excluded from
   request logs (already built).
5. **gp3 storage** (already) and rightsizing storage growth alarms instead of
   over-provisioning.
6. **CloudFront PriceClass_100** (already set) — Nigeria is served via Europe
   edges either way at this class; fine.
7. **Scheduled scale-down of a staging environment** (if you run one) to zero
   outside working hours — never do this to production.
8. **AWS Budgets** with alerts at 80%/100% of the profile figure — costs
   nothing, catches runaway spend (see §9).
9. **Recordings through CloudFront** (`cdn-recordings.tf`, off by default):
   lesson recordings are the largest objects and are re-watched, so serving
   them from the edge cache replaces most of S3's per-GB internet egress. Turn
   on by setting the key pair in Step 2. Signed URLs only; nothing goes public.
10. **Documents to Glacier Instant Retrieval after a year**
    (`documents_archive_tier_days`, default 365; objects > 128 KB) — ~80%
    cheaper to keep, same instant reads. Already applied by `s3.tf`.
11. **Approval attachments removed 6 years after the decision** (the
    `workflow.attachmentRetention` job) and **abandoned uploads after a day**
    (`documents.abandonedUploads`) — both cap what the bucket accumulates. Watch
    per-school growth on **Operator → Storage**.

### 3.5 Cost cuts to REFUSE (they have user consequences)
| Tempting cut | Saves | Why not |
|--------------|-------|---------|
| Single-AZ RDS | ~$29/mo | A single AZ event takes every school down for as long as recovery takes; Multi-AZ fails over in ~1–2 min. This is the cheapest insurance you will ever buy. |
| Drop to 1 web/1 api task | ~$36/mo | Zero-downtime deploys and any task crash both require ≥2; one task = visible outages on every deploy. |
| Remove WAF | ~$12/mo | The rate-limited login guard is the *backstop* to the WAF, not a replacement; schools' portals face the public internet. |
| Shorter/no DB backups | ~$0–5/mo | Backup retention within instance-size is effectively free; cutting it only removes your restore path. |
| NAT instance instead of NAT Gateway | ~$30/mo | Real saving but you now own patching/failover of a single point of egress failure (webhooks, email, Paystack calls all die silently). Revisit only with dedicated ops capacity. |
| Skipping CloudFront ("ALB is enough") | ~$0–15/mo | Loses the WAF attachment point, TLS edge, and caching; ALB then needs its own public exposure hardening. |

---

## 4. First-time deployment procedure

Work in order. Times assume the prerequisites in §1 are in hand.

### Step 1 — AWS account bootstrap (once, ~1 h)
1. Enable MFA on root; create the admin identity; sign out of root forever.
2. Set the account's default region `eu-west-1` (or the region counsel
   approved — cross-border transfer position, LEGAL_ROLLOUT row 4; if
   `af-south-1` is chosen, adjust `region`/`azs` in tfvars and re-check
   instance-type availability).
3. Enable **Cost Explorer** and create an **AWS Budget** (§9).
4. Create the Terraform state backend: an S3 bucket
   (`sms-terraform-state-<acct>`, versioned, encrypted) + DynamoDB lock table
   — copy `backend.tf.example` → `backend.tf` and fill these in.

### Step 2 — Terraform variables (~30 min)
`cp terraform.tfvars.example terraform.tfvars` and set:
```hcl
project          = "sms"
environment      = "prod"
region           = "eu-west-1"
domain_name      = "app.maestro-sms.com"     # or apex
route53_zone_id  = "Z..."                     # the hosted zone from §1.1
github_repo      = "nwosumajor/maestro-sms"   # OIDC trust
# Launch profile = keep every sizing default (db.t4g.small, 2+2 tasks,
# multi_az=true, replicas=0, proxy=false).
paystack_secret_key = ""   # set LIVE key here or rotate in later via console
# OPTIONAL — serve lesson recordings from CloudFront (see §3.4 item 9):
#   openssl genrsa -out cdn.pem 2048 && openssl rsa -pubout -in cdn.pem -out cdn.pub.pem
# recordings_cdn_public_key_pem  = file("cdn.pub.pem")
# recordings_cdn_private_key_pem = file("cdn.pem")   # -> Secrets Manager, API only
```
The API refuses to START if only part of the recordings CDN is configured
(`CDN_RECORDINGS_DOMAIN` / `CDN_KEY_PAIR_ID` / `CDN_PRIVATE_KEY` /
`CDN_DISTRIBUTION_ID`) — set both key variables or neither; Terraform supplies
the rest. When a teacher REMOVES or REPLACES a recording the API clears that
file from the edge caches (`cloudfront:CreateInvalidation`, granted to the API
task role on this distribution only); the outcome (`done`/`failed`) is on the
`lms.live.recording.delete` audit row. Retention expiries do not invalidate —
the edge copy is reachable only by a signed link issued before the delete, which
lasts 3 hours. Invalidations are free for the first 1,000 paths a month. Keep `cdn.pem` out of the repo like every other secret.
Never commit `terraform.tfvars` or `backend.tf` (already gitignored).

### Step 3 — Apply (~25 min; CloudFront is the slow part)
```bash
cd infrastructure/terraform
terraform init
terraform plan -out prod.plan    # READ the plan — ~90 resources, nothing destructive on first run
terraform apply prod.plan
```
Outputs to record: ALB DNS, CloudFront domain, ECR repo URLs, the GitHub OIDC
role ARN, RDS endpoint, the S3 documents bucket.
ACM validation + CloudFront distribution can take 15–30 min; DNS records for
the domain are created in the hosted zone automatically (`route53.tf`).

### Step 4 — Populate the out-of-band secrets (~30 min)
Terraform generates DB passwords, `AUTH_SECRET`, `DATA_ENCRYPTION_KEY`, and
`METRICS_TOKEN` itself. You supply via tfvars (§2): Paystack LIVE key, Stripe
key (+ webhook secret after Step 7), email API key + provider + from, Sentry
DSN, Twilio (when ready).

> ⚠️ **`PUBLIC_WEB_URL` must be the real public origin** (`https://<domain>`),
> and it must be set BEFORE the first live payment. It is what a payer is
> redirected back to after paying, and the platform verifies the charge on that
> return (§7.1). Unset, it falls back to `http://localhost:3000`, which a
> gateway cannot reach — so nothing verifies on return and the whole flow
> silently depends on webhooks alone. It is a plain env var, not a secret; the
> failure mode is a paid subscription showing "Awaiting payment".

> ⚠️ **`DATA_ENCRYPTION_KEY` is generated once and must never change** — it
> derives the per-tenant field-encryption keys for medical/salary/bank/card
> data. Losing or rotating it without a re-encryption migration bricks that
> data. Confirm the state bucket versioning (Step 1.4) and additionally store
> a sealed offline copy of this one secret (e.g. printed, in a safe) — this is
> the single most important disaster-recovery artifact.
>
> **Escrow it before the first school goes live** — a database backup cannot
> restore it. The four steps, and the quarterly check that the escrowed copy is
> still the right key, are in `docs/RUNBOOK-BACKUP-RESTORE.md` §6. The
> application records which key the database was written with and refuses to
> start with any other, so a changed key is a failed deploy, not lost data.

> **New permissions need the SEED to re-run.** Role→permission rows are seeded,
> not migrated, so a release that adds a permission (recent examples:
> `platform.revenue.read`, `member.scan`, `attendance.amend.review`) leaves the
> endpoint 403-ing — even for super_admin — until `prisma db seed` runs against
> the live database. The one-off `migrate` task in Step 5 does this, so a normal
> deploy is fine; it only bites if you run `migrate deploy` by hand and skip the
> seed.

### Step 5 — First application deploy (~20 min)
1. In GitHub → repo → Settings → Secrets and variables → Actions, set the
   workflow's expected values (role ARN, region, ECR repos — see the `env:`
   block at the top of `.github/workflows/deploy.yml`).
2. Trigger the `deploy` workflow (push to main or manual dispatch). It will:
   build+push both images to ECR → **run the one-off migrate task and wait**
   (Prisma `migrate deploy`, then RLS SQL files applied idempotently, then
   seed) → roll `web` and `api` services to the new image.
3. Watch: ECS console → services reach steady state; the migrate task exits 0.

**Bootstrap the platform owner — the first deploy only.** On a fresh database
nothing else gives `owner@sms.platform` a usable password: production seeds NO
demo data, and without a password the seed creates the owner account UNUSABLE
on purpose (it logs `PLATFORM_OWNER_PASSWORD unset`). So:
1. Before the first deploy, set `platform_owner_password` (sensitive; e.g.
   `export TF_VAR_platform_owner_password='<long random value>'`) and
   `terraform apply`. It is stored in Secrets Manager and handed ONLY to the
   one-off migrate task.
2. Deploy. Sign in as `owner@sms.platform` (Step 6), **enrol TOTP and change
   the password** in /account.
3. **Clear it**: `unset TF_VAR_platform_owner_password` (or set it to `""`) and
   `terraform apply` again. This matters: while it is set, EVERY release's seed
   re-applies it — the documented recovery path — and would undo the change you
   just made. Clearing it removes the secret and the migrate task's reference;
   the deploy pipeline copies the latest task revision, so later releases never
   touch the owner's password.

`manager@sms.platform` is created UNUSABLE in production and never shares the
owner's password. Invite platform staff from the operator console instead.

### Step 6 — Smoke verification (~30 min) — do not skip

**Run the rehearsal first; tick the rest by hand.**

```bash
export I_KNOW_THIS_IS_A_THROWAWAY_ACCOUNT=yes   # it writes probe objects and reads the DB
export REHEARSAL_URL="https://<domain>"
export DOCS_BUCKET="$(terraform -chdir=infrastructure/terraform output -raw documents_bucket)"
export RDS_INSTANCE_ID="<instance id>"
export DB_URL="postgresql://major_user:<pw>@<rds endpoint>/sms"   # the APP role, not the superuser
./infrastructure/scripts/go-live-rehearsal.sh --phase all
```

It executes and verifies rather than instructing, and writes a dated gap log.
Three outcomes, and **a SKIP is a finding**: it names something the run did not
prove and why. Anything still on the SKIP list at go-live is being taken on
trust — decide each one deliberately. A run where every phase degraded to SKIP
exits non-zero, because a rehearsal that checked nothing must not read like a
clean one.

It covers the lifecycle rule that makes deletions real, the delete-marker
mechanism, bucket and RDS posture, the public surface (including that an
unsigned webhook is rejected, which is the proof signature verification is
running in *this* deployment), RLS on every tenant table in the **deployed**
schema, the least-privilege role, and demo-account hygiene. What it cannot
reach — a browser session, a real mailbox, the inside of the VPC — it says so.

The remaining manual checks:

```
[ ] https://<domain>/            → homepage 200 over TLS (CloudFront header present)
[ ] /api health + login          → sign in as the platform owner (owner@sms.platform,
                                    bootstrapped in Step 5) — CHANGE ITS PASSWORD and
                                    enable TOTP, then CLEAR platform_owner_password and
                                    re-apply (Step 5, item 3)
[ ] ROLE-HEAVY login             → also sign in as a principal/school_admin and load a few
                                    pages. Their session cookie is the largest (most roles/
                                    modules); an owner-only test once masked a proxy-header
                                    502 that only role-heavy sessions triggered. The route
                                    smoke enforces a 3 KB session-cookie budget — keep it.
                                    (nginx exists ONLY in local compose; prod is CloudFront →
                                    ALB → ECS, whose header limits are higher but not infinite.)
[ ] /metrics from the INTERNET    → must NOT be Prometheus output. <domain>/metrics
                                    reaches the NEXT APP (the ALB forwards only /ws/*
                                    to the API), so expect a redirect to /login — NOT
                                    the 401/403 this line used to predict, and a 200
                                    with `# HELP` would mean the API is internet-exposed.
[ ] /metrics from INSIDE the VPC  → no token 403, correct token 200. This is the only
                                    place the METRICS_TOKEN wiring is observable; from
                                    outside you are not talking to the API at all, so
                                    a green gate here has never proved it. Scrape via
                                    Cloud Map or the API target group.
[ ] WebSockets                   → open a game/live screen, LiveDot shows "Live" (proves /ws/* ALB routing)
[ ] Document upload + download   → proves S3 presigner + KMS + bucket policy
[ ] RDS: connect as major_user   → `SELECT` on a tenant table w/o GUC returns 0 rows (RLS live);
                                    `CREATE TABLE` fails (least-privilege role real)
[ ] Email: trigger a set-password invite → arrives, SPF/DKIM pass (check headers)
[ ] Seed hygiene: no demo logins → `SELECT email FROM "user" WHERE email LIKE
                                    '%@demo.school'` returns NO rows. Demo data needs
                                    SEED_DEMO_DATA=true, which nothing in the cloud sets;
                                    a row here means a database seeded before that gate,
                                    so disable or re-password every one of them.
```

### Step 7 — Payment rails (~1 h, needs live business accounts)

Money is the one subsystem where a wrong URL fails silently: the payer is
charged, the gateway reports success, and the ledger never hears. Do this step
exactly, and run the verification at the end rather than assuming.

#### 7.1 The URL paths (get these right first)

**Every gateway-facing URL goes through `/api/webhooks/*`, NOT `/api/sms/*`.**

That is not a style preference. The general BFF at `/api/sms/*` mints a Bearer
token from the caller's **session** and returns `401` without one — a gateway
has no session — and it forwards only `Authorization` and `x-stepup`, so the
signature header would be dropped even if it did pass. A webhook sent there is
rejected 100% of the time. `/api/webhooks/*` is a separate, deliberately
sessionless route that forwards the **raw bytes** (`arrayBuffer()`, never
re-serialised JSON — Paystack HMACs the raw body and Stripe HMACs
`${timestamp}.${rawBody}`, so a byte-identical re-encode still breaks the
signature) plus exactly the signature headers, and only for an allowlisted
provider.

| Purpose | Set it in | URL to configure |
|---|---|---|
| Paystack webhook | Paystack dashboard → Settings → API Keys & Webhooks | `https://<domain>/api/webhooks/paystack` |
| Stripe webhook | Stripe dashboard → Developers → Webhooks | `https://<domain>/api/webhooks/stripe` |
| M-Pesa callback | Daraja app config | `https://<domain>/api/webhooks/mobile-money/mpesa` |
| MTN MoMo callback | MTN portal (delivers by **PUT**) | `https://<domain>/api/webhooks/mobile-money/mtn` |
| Airtel callback | Airtel Africa portal | `https://<domain>/api/webhooks/mobile-money/airtel` |
| Twilio delivery status | Twilio Console → Messaging Service → **Status callback** | `https://<domain>/api/webhooks/twilio` |

Anything not on that allowlist returns **404** by design; the allowlist lives in
`apps/web/app/api/webhooks/[...path]/route.ts`.

**`PUBLIC_WEB_URL` must be the real public origin** (e.g. `https://<domain>`),
not a placeholder. It is not cosmetic — it is what a payer is redirected back
to after paying, and the platform verifies the charge on that return:

| Return path | Used by |
|---|---|
| `https://<domain>/fees/<invoiceId>?verify=1` | parent fee payments |
| `https://<domain>/billing?verify=<reference>` | school subscription payments |

Both settle through the same idempotent path the webhook uses, so a webhook that
never arrives is recovered the moment the payer lands back. Get this wrong and
the flow silently depends on webhooks alone — which is exactly how a paid
five-year subscription sat showing "Awaiting payment".

#### 7.2 Secrets and configuration

Into Secrets Manager (Step 4), then redeploy the api service:

| Variable | Needed for | Notes |
|---|---|---|
| `PAYSTACK_SECRET_KEY` | cards, bank transfer, dedicated NUBAN | `sk_live_…` |
| `PUBLIC_WEB_URL` | verify-on-return, receipts, invites | the public origin |
| `STRIPE_SECRET_KEY` + `STRIPE_WEBHOOK_SECRET` | USD rail | only when Stripe is switched on |
| `PAYSTACK_DEDICATED_BANK` | per-pupil virtual accounts | optional |
| `MPESA_*` / `MTN_MOMO_*` / `AIRTEL_*` | mobile money | per rail; see CLAUDE.md — no provider sandbox has ever been exercised |
| `TWILIO_ACCOUNT_SID` + `TWILIO_AUTH_TOKEN` + `TWILIO_FROM` | SMS / WhatsApp message credits | the auth token also **verifies the status callback** — without it every callback is refused, which is the safe direction but disables credit refunds |
| ~~`PLATFORM_FEES_COMMISSION_PERCENT`~~ | **removed** — the platform's cut is the operator's take-rate on each charge (`platform_fee_config`), the only source; a subaccount is always created at 0% | — |

#### 7.3 Switch the rails on (operator console)

Credentials being present does not enable a rail — that is a separate,
deliberate commercial decision. At `/operator` → **Payment channels**:

1. Enable **PAYSTACK**. The startup default is Paystack-only; every other rail
   is off until you fund and support it.
2. Press **Test connection** on each enabled rail. This calls the gateway and
   reports the account's real **settlement currencies** — the answer that
   decides whether a charge succeeds.
3. ⚠️ **ENTERPRISE is priced in USD.** If the Paystack account is not enabled
   for USD, a USD checkout is refused with an actionable message and the tier
   can only be bought in naira. Either enable USD on the Paystack account
   (Settings → Preferences, or ask Paystack support) or accept naira-only —
   both work, but decide it deliberately. The checkout defaults to whichever
   currency can actually be charged and flips back to USD automatically once
   the account supports it, with no redeploy.
4. Confirm the **daily payment health check** is scheduled
   (`PAYMENT_HEALTH_CRON`). It alerts the platform owner on a *transition* —
   a working rail breaking, or recovering — not on every run.

#### 7.4 Message credits (SMS / WhatsApp)

Credits are money on a second ledger, and they follow the same three rules as
the payment rails — a purchase must not depend on a webhook, a charge must be
reconcilable, and a sweep that could not run must never read as a clean result.

1. **Status callback** (table in §7.1). A send is charged when Twilio ACCEPTS
   it, which is not the same as delivering it: a carrier reject arrives minutes
   later on this callback and refunds the credit. Without the callback
   configured the school stays charged for messages that never arrived.
2. **The callback is signature-verified** with `TWILIO_AUTH_TOKEN` (HMAC-SHA1
   over the URL plus sorted parameters). It is a public route that hands credits
   back, so an unverifiable callback is REFUSED rather than trusted — and it
   still answers 2xx either way, because a non-2xx makes Twilio retry for hours.
   If refunds never appear, check that `PUBLIC_WEB_URL` matches the URL
   registered in the Twilio console **exactly**: the signature covers the URL,
   so `https://x/` and `https://x` produce different signatures.
3. **Reconciliation** runs daily and can be triggered at
   `POST /notifications/credits/reconcile/run` (`fee.reconcile.run`). It
   compares charged credits to messages Twilio says it sent, in both directions:
   credits charged with no matching message, and messages sent with no charge —
   the second being the platform paying for something it never billed. The
   result is on `/operator/message-credits`, which also warns when the sweep
   has not run recently.
4. ⚠️ **A credit purchase is recovered by the CARD reconciliation sweep**
   (`POST /fees/reconciliation/run`), not the credit one — bundles are bought on
   the Paystack rail like everything else. Three bundles worth NGN 74,000 were
   once charged and never credited because that sweep handled `invoice` and
   `subscription` and silently dropped `credits`. Verify a real bundle purchase
   end to end at go-live.

#### 7.5 Per-school settlement (before a school takes its first fee)

Parent fee payments split to the school's **own** bank via a Paystack
subaccount. Until a school registers one, its collections settle into the
**platform's** account and are recorded as a debt on `/fees/reports`
("₦X of parents' payments is held by the platform"). That is visible and
recoverable, but it should not be the steady state.

Have each school set this up at `/fees/reports` → **Fee settlement account**
before inviting parents to pay. The form resolves the account NAME from the
bank and requires the school to confirm it — creating a subaccount proves an
account exists, never whose it is.

#### 7.6 Verification — do not skip

1. **Fee payment**: raise a ₦100 invoice, pay it with a real card. Confirm the
   webhook posts the payment, the invoice goes PAID, the receipt fires, and the
   split settles to the school's subaccount.
2. **Subscription payment**: buy the cheapest tier for one month. Confirm you
   land back on `/billing?verify=…`, the banner says **"Payment confirmed"** and
   names the new period end, and the history row shows **Paid** with a receipt
   link. A row still showing *Awaiting payment* means the callback URL or
   `PUBLIC_WEB_URL` is wrong.
3. **Idempotency**: redeliver the event from each dashboard. The balance must
   not double-credit and the subscription period must not extend twice.
4. **Recovery**: with the invoice still open, delete nothing — instead run
   `POST /fees/reconciliation/run` and confirm it reports
   `subscriptionCharges`/`invoiceCharges` seen and `0` recovered. A non-zero
   `recovered` on a healthy system means webhooks are not being delivered.
5. **Routing and signature check**: POST an unsigned `{}` to each URL and
   compare against the expected code — this proves the path reaches the right
   handler *and* that verification runs:

   | URL | Expected | Why |
   |---|---|---|
   | `/api/webhooks/paystack` | **401** | signature verified and rejected. A 200 means verification is not running; a 404 means the path is wrong |
   | `/api/webhooks/stripe` | **2xx** | reaches the handler; it no-ops until `STRIPE_WEBHOOK_SECRET` is set, then rejects bad signatures |
   | `/api/webhooks/mobile-money/mpesa` | **2xx** | mobile-money callbacks must ALWAYS answer 2xx — a non-2xx makes some rails retry for ever |
   | `/api/webhooks/twilio` | **2xx** | reaches the handler; an unsigned callback is refused inside it, not by the status code |
   | `/api/webhooks/anything-else` | **404** | the allowlist holds |

   A **404 on any of the first three means the URL is wrong**, and that is the
   failure this step exists to catch: for mobile money it is unrecoverable in
   the moment, because those callbacks are delivered once with no retry.

### Step 8 — Observability & alarms (~20 min; provisioned by Terraform)
The detection layer is code (`alarms.tf`, `autoscaling.tf`) — your job here is
confirmation, not creation:
1. Set `alert_email` (and `monthly_budget_usd`) in tfvars BEFORE the apply,
   then **click the SNS confirmation links** in the two emails that arrive
   (one per region — the outside-in probe alarms from us-east-1).
   Unconfirmed subscription = silent alarms.
2. What's armed: ALB target-5xx + LB-5xx, p95 latency > 2s (web/api),
   unhealthy targets, ECS CPU saturation (auto-scaling at ceiling), RDS
   CPU/storage/connections/memory, Redis memory/evictions (both nodes), a
   **Route 53 external health probe** on `https://<domain>/` (the
   wake-someone-up alarm — catches dead DNS/CloudFront that internal metrics
   can't see), and AWS Budget alerts at 80% actual / 100% forecast.
3. **Auto-scaling** is armed on both services: floor = `desired_count` (2 —
   redundancy never sacrificed), ceiling 10, target-tracking on CPU 60% AND
   ALB requests-per-target (leading indicator); scale-out 60s, scale-in
   conservative. Note `terraform apply` never resets the live count
   (`ignore_changes = [desired_count]`).
4. Sentry DSN in (via §2); throw a test 500, see it arrive with request +
   tenant context.
5. Fire drill: stop one api task in the console → unhealthy-target alarm →
   email arrives → service self-heals. Now you've seen the loop once before
   it matters.

### Step 9 — Backup & restore DRILL (before first paying school)
1. Confirm automated RDS snapshots are on (Terraform default) and take one
   manual snapshot tagged `pre-golive`.
2. **Restore it** to a throwaway instance, connect, verify a tenant's rows
   exist, then delete the instance. An untested backup is a hope, not a
   backup. Record time-to-restore — that's your real RTO (publish per
   LEGAL_ROLLOUT row 39).
3. Enable RDS deletion protection (console toggle) on the production instance.
4. **S3: confirm the lifecycle rule is applied** (`aws s3api
   get-bucket-lifecycle-configuration --bucket <documents bucket>` must return
   `expire-noncurrent-versions`). **This is a data-protection control, not a
   cost lever.** The bucket is versioned and the application deletes without a
   version id, so a `DeleteObject` writes a DELETE MARKER and keeps the bytes —
   every deletion the product promises (NDPR erasure, lesson-recording
   retention, the declined-applicant purge) reports success and removes
   nothing until this rule expires the noncurrent version.
   `documents_noncurrent_retention_days` (default 7) is both the window in
   which an accidental delete is recoverable AND the lag on every promised
   deletion, so shortening it tightens the privacy guarantee and lengthening it
   weakens it.
   // This step used to say "shift non-current versions to Glacier after 30
   // days (cost lever, zero user impact)". That keeps minors' records for ever
   // at a lower price, which is the opposite of what an erasure request means.
   Lesson recordings additionally move to Intelligent-Tiering after
   `documents_recording_tiering_days` — that one IS a cost lever, and the only
   part of the bucket big enough to be worth one.

### Step 10 — Go-live gate
```
[ ] go-live-rehearsal.sh --phase all exits 0, and every remaining SKIP in the
    gap log has been read and consciously accepted (a SKIP is a finding)
[ ] S3 lifecycle rule `expire-noncurrent-versions` present — without it every
    deletion this platform reports is a delete marker over intact bytes
[ ] Legal effective + acceptance flow live (LEGAL_ROLLOUT §7 checklist done)
[ ] Owner account: strong password + TOTP; demo accounts neutralized
[ ] All §6 smoke checks green, §7 payment tests settled, §8 alarms firing to a human
[ ] Webhook URLs point at /api/webhooks/*, NOT /api/sms/* (§7.1) — an unsigned
    POST to the Paystack one returns 401, proving verification runs
[ ] PUBLIC_WEB_URL is the real origin, and a live subscription purchase came
    back to /billing?verify= showing "Payment confirmed" and the new period
[ ] Paystack account settlement currencies confirmed via Test connection (§7.3)
    — decide naira-only vs USD-enabled for ENTERPRISE deliberately
[ ] If SMS/WhatsApp are live: a real bundle purchase credited the school, the
    Twilio status callback is registered and signature-verified, and
    /operator/message-credits shows a recent reconciliation run (§7.4)
[ ] Restore drill documented (§9)
[ ] First real school onboarded via /onboard → approve → provision → their
    admin signs in via invite link — the full production path, once, yourself
```

---

## 5. Recurring operations

| Cadence | Procedure |
|---------|-----------|
| Every deploy | Push to main → CI gates (typecheck, unit, RLS e2e) → deploy workflow. Rolling deploy = zero downtime with ≥2 tasks/service. Watch the migrate task result — a failed migration halts the roll (services stay on the old image). |
| Weekly | Skim Sentry + the 5xx alarm history; check RDS storage growth trend. |
| Monthly | Cost Explorer vs budget; review CloudWatch log volume; `terraform plan` (should be empty — drift check). |
| Quarterly | Restore drill (§9.2); rotate the Paystack/Stripe/email keys if staff changed; review WAF blocked-request sample for false positives. |
| Per scale milestone | See §6 triggers. |

**Postgres minor upgrades:** RDS auto-minor-version-upgrade during the
maintenance window (Multi-AZ = brief failover, ~1–2 min, off-peak). Major
version upgrades: snapshot → test-restore → upgrade in window, never same-day.

---

## 6. Scaling triggers (when to spend more)

| Signal | Action | Cost delta |
|--------|--------|-----------|
| The `cpu-saturated` alarm fires (auto-scaling pinned at its ceiling) | Raise `api_max_count`/`web_max_count` — scaling to the current ceiling is already automatic (target-tracking on CPU 60% + ALB req/target, floor 2) | ~$15/extra ARM task |
| DB connections approaching max (t4g.small ≈ ~400 with default params; watch the alarm) | `enable_rds_proxy = true` — decouples connection count from task count (the app's GUC handling is already pooler-safe) | ~$22+ |
| DB CPU > 70% sustained on reads (analytics, lists) | `db_read_replica_count = 1` — the read/write split (Phase 1 scaling work) routes read-only tenant paths to it automatically via `DATABASE_REPLICA_URL` | ~$29 (t4g.small) |
| DB CPU high on writes / IO waits | Upsize instance class (t4g.small → m7g.large → r7g.xlarge). Multi-AZ makes this a failover-blip, not an outage: modify, it applies to standby first | 2–6× DB line |
| Redis memory/eviction alarms | Upsize node type (micro → small → m7g.large) | ~$13 → ~$100 |
| NAT data charges climbing | Add VPC endpoints (§3.4.3) before anything else | negative |
| > ~1,500 schools | Execute the remaining phases of the scaling program (partitioning, per-tenant rate limits are env-toggleable already, load test) before, not after, the growth | engineering time |

---

## 7. Incident & disaster scenarios

**Bad deploy (app broken, infra fine):** re-run the deploy workflow pinned to
the previous image tag (every push tags by SHA) — ECS rolls back in minutes.
Migrations are forward-only: never roll back a migration in prod; fix forward.

**AZ failure:** ALB + ECS span 2 AZs; RDS Multi-AZ fails over automatically
(~1–2 min of DB errors, tasks reconnect). NAT is single-AZ — outbound calls
(webhooks OUT, email, Paystack API) from the surviving AZ pause until the AZ
returns or you re-point the private route table; inbound user traffic is
unaffected. Accepted launch-profile tradeoff; add a second NAT (~$35/mo) when
revenue justifies it.

**Region failure (rare, catastrophic):** recovery = new region: Terraform
apply + restore latest snapshot (cross-region snapshot copy is a cheap ~$2–5/mo
insurance — enable it) + S3 cross-region replication if documents are
business-critical (defer at launch; report cards regenerate). Publish RTO
honestly per what the drill shows (~half a day), not aspirationally.

**Data breach suspicion:** breach runbook (LEGAL_ROLLOUT §7) — preserve
CloudWatch logs + audit tables (append-only), DPO makes the 72-hour NDPC call,
rotate `AUTH_SECRET` (in a breach: rotate WITHOUT setting the previous-secret
window — the global logout is the point) and affected credentials.
Never rotate `DATA_ENCRYPTION_KEY` in panic (see Step 4 warning).

**Routine AUTH_SECRET rotation (graceful — no fleet logout):**
1. Read the current value: `aws secretsmanager get-secret-value --secret-id
   sms/auth-secret`.
2. Set `auth_secret_previous = "<that value>"` in tfvars.
3. `terraform apply -replace=random_password.auth_secret` — new secret signs
   everything; old sessions/invites/reset-links keep verifying via the window.
4. After 30 days (longest-lived token = 7-day invites, sessions re-signed on
   activity), clear `auth_secret_previous` and apply again — the old secret is
   now fully retired.
Session claims are also **revalidated mid-session** (`GET /auth/refresh`,
default every 10 min of activity — `SESSION_CLAIMS_REFRESH_SEC` tunes it): a
revoked role, disabled/locked account, or suspended school kills or updates
the live session within minutes; a transient API failure never logs anyone
out (fail-open on availability, fail-closed on explicit revocation).

**Paystack/Stripe outage:** payments fail closed, ledgers stay consistent
(webhook-driven, idempotent). No action beyond status-page comms; parents
retry.

**Redis loss:** queues/cache/pub-sub degrade — notifications delay, live
screens fall back to polling (built), entitlement caches re-warm. ElastiCache
node replacement is automatic; no data of record lives in Redis.

**Runaway cost:** Budget alarm → Cost Explorer group-by-service → the usual
suspects are NAT data (add endpoints), log ingestion (drop a noisy logger),
or a scaling loop (cap max task count).

---

## 8. Security hardening checklist (production posture)

```
[ ] Root MFA'd and unused; no long-lived IAM access keys anywhere (CI = OIDC)
[ ] METRICS_TOKEN set; /metrics rejects unauthenticated scrapes
[ ] RDS: deletion protection ON, not publicly accessible (module default),
    encrypted (KMS), in the no-internet data tier
[ ] S3 documents bucket: block-public-access ON (module default), KMS CMK
[ ] Secrets only in Secrets Manager; task role scoped to exactly its secrets
[ ] WAF managed rule groups in BLOCK mode after a 1-week COUNT-mode bake-in
    (watch for false positives on school traffic first)
[ ] CloudTrail ON (account-wide, all regions) — it's ~$0 at this volume and
    the first thing forensics needs
[ ] GuardDuty ON (~$5–15/mo at launch volume) — cheap managed threat detection
[ ] Database audit for the PRIVILEGED roles: pgaudit in the RDS parameter group
    (shared_preload_libraries=pgaudit, pgaudit.log='write,ddl', pgaudit.role
    covering the migrate/retention roles), so a direct write that bypasses the
    app is attributable. The app audits its own writes; a payment deleted by
    SQL is invisible to it (it is how an invoice was found PAID with money
    owed). NOT YET VERIFIED on RDS — apply and confirm a test DELETE is logged.
[ ] Nobody holds the superuser/migrate credential day to day: break-glass only,
    every use recorded. Run /operator/ledger-integrity after any manual SQL.
[ ] Owner + all platform staff: TOTP enforced; step-up-guarded endpoints tested
[ ] Demo/seed accounts removed or repassworded (Step 6)
[ ] Quarterly access review: who can assume the admin role, who's in GitHub
    with push-to-main
```

---

## 9. Cost governance setup (15 minutes, do in Step 1)

1. **AWS Budget:** provisioned by Terraform (`monthly_budget_usd`, alerts at
   80% actual / 100% forecast to `alert_email`) — just set the two tfvars.
2. **Cost allocation tags:** activate the `Name`/project tags Terraform sets,
   so Cost Explorer can split by component (console, once).
3. **Cost anomaly detection:** one monitor, default settings, same SNS topic
   (console, once).
4. Review §3.4 levers at month 2 (Savings Plan) and month 3 (RDS RI) once
   usage is proven — reserving before observing is how you buy the wrong size.

---

## 10. Known deviations to decide explicitly (sign off, don't drift)

| Decision | Default in code | Production recommendation |
|----------|-----------------|---------------------------|
| Region | `eu-west-1` | Confirm with counsel (NDPA transfer position); `af-south-1` costs ~10–15% more and has all needed services — acceptable if required. **Not `us-east-1`** despite marginally lower prices (~5% overall): Lagos→Dublin is ~100–120 ms on the West-African submarine cables vs ~160–190 ms to Virginia — a user-visible penalty on every request — and storing minors' data in a GDPR-jurisdiction region is materially easier to defend to the NDPC than a US transfer. ~$15/mo saved is not worth either. |
| Redis transit encryption | off | Turn ON (`redis_transit_encryption=true`) — inside-VPC risk is low but the flag exists and the auth token wiring is built; cost is zero. |
| Single NAT | 1 gateway | Accept at launch (documented in §7); revisit at Growth profile. |
| RDS Proxy | off | Off at launch is correct; §6 trigger governs. |
| Demo data in prod | **None.** The seed runs on every migrate task but writes the demo school and its accounts only when `SEED_DEMO_DATA=true`, which nothing in the cloud sets (fail-closed). | Leave `SEED_DEMO_DATA` unset in the cloud. Verify in Step 6 that no `@demo.school` account exists; one that does predates the gate and must be disabled or re-passworded. |
| Platform owner sign-in | `owner@sms.platform` is created **unusable** unless `platform_owner_password` is set; `manager@sms.platform` is unusable unless its own `PLATFORM_MANAGER_PASSWORD` is set, and never shares the owner's. | Set `platform_owner_password` for the FIRST deploy only, sign in, enrol TOTP, change the password, then clear the variable and re-apply (Step 5) — left set, every release resets the owner's password. Invite further platform staff from the console. |
| Staging environment | none | Optional: a scale-to-zero copy (~$60–80/mo if always-off outside hours). The strong test suite + smoke script partially substitutes at launch. |
