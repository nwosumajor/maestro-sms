# Runbook — moving from the single server to AWS

> **What this is.** The procedure for moving a live MAESTRO-SMS from the single
> server (see the single-server runbook) to the AWS setup in
> `infrastructure/terraform`, without losing a record, a file or the ability to
> read encrypted data, and with a way back at every step until the last one.
>
> **The shape of it.** Build AWS beside the server. Rehearse the whole move on a
> copy. Then, in one announced window: stop writes, copy the last data across,
> **prove** the copy is identical, switch one DNS record. The old server stays
> ready to take the traffic back for a week.
>
> **What does NOT change.** The code (the same commit runs on both), the domain,
> the encryption key, the payment gateways' webhook addresses, every user's
> password. Families notice a maintenance page for under an hour, and nothing
> else.

## 1. When to move

Move when the single server is genuinely limiting, not because AWS feels more
serious — it costs four to ten times as much. The triggers (single-server
runbook §17.2): CPU above 70% through the school day; the database above half the
disk; slow pages at peak; a contract requiring availability one server cannot
honestly promise; or roughly 40–60 active schools. Have three months of AWS costs
in hand before you start (production deployment guide §3 has the estimate).

## 2. What moves, and how

| Thing | On the single server | On AWS | How it moves |
|---|---|---|---|
| Code | Images from GHCR, tag = commit | Images from ECR, tag = commit | `deploy.yml` builds the **same commit** into ECR |
| Database | Postgres 16 in Docker | RDS Postgres 16 | Dump → restore → **verified identical** (`migration-verify.sh`) |
| Uploaded files | R2 `maestro-documents` | S3 documents bucket | `rclone` copy, run twice (bulk early, then the last changes) and checked |
| Encryption key | `DATA_ENCRYPTION_KEY` in `.env` | Secrets Manager | **The same key**, carried over (§4.2) — never a new one |
| Auth secret | `AUTH_SECRET` in `.env` | Secrets Manager | Carried over, so nobody is signed out (optional, §4.2) |
| Redis | A container | ElastiCache | Nothing to move: queues are empty in maintenance and jobs re-register |
| DNS | Cloudflare, record → tunnel | Cloudflare, record → CloudFront | One record changed at cutover; changed back to undo |
| Backups | Hourly dumps to R2 and Backblaze B2 | RDS automated backups + AWS Backup | New regime from day one on AWS; the R2 and Backblaze copies are kept 90 days |
| Email, SMS, payments | Provider keys in `.env` | Secrets Manager / tfvars | Same keys; webhook URLs unchanged (same domain) |

**Both databases must be Postgres 16.** `rds.tf` pins `engine_version = "16"` and
the compose file runs `postgres:16-alpine`. Do not upgrade either during the move.

## 3. What the Terraform provides for a migration

The Terraform was first written for a **new** database: it generates its own
`DATA_ENCRYPTION_KEY`, and gives the database no way in from outside the
application. Two additions make it fit for moving an **existing** one in.

### 3.1 The existing encryption key — `existing_data_encryption_key`

Set it (and, optionally, `existing_auth_secret`) in `terraform.tfvars`, and the
tasks receive **your** key instead of the generated one
(`infrastructure/terraform/secrets.tf`). Without it the application refuses to
start against your data — correctly — and editing the secret in the AWS console
does not help, because the next `terraform apply` writes the generated value back.

- The generated key stays in the Terraform state, untouched and protected by
  `prevent_destroy`; it is simply not what the tasks receive.
- Once a migrated database is running, the variable must **stay set for ever**.
  Clearing it hands the tasks the generated key, and the application refuses to
  start.
- The variable's own check accepts only a 44-character base64 string ending in
  `=` — the exact shape of 32 random bytes — so a truncated paste is refused at
  `plan`, not discovered at start-up.

### 3.2 A temporary way into the private database — `enable_migration_bastion`

RDS lives in private subnets that only the application can reach. To restore the
dump and to verify it you need a path in for an hour.
`infrastructure/terraform/migration-bastion.tf` provides one: a `t4g.nano` reached
**only** through AWS Systems Manager — no SSH, no key pair, no inbound rule — with
outbound access to the SSM endpoints (443) and the database (5432) only, and an
ingress rule on the database that exists only while the bastion does. Off by
default; on for the rehearsal and the cutover, off afterwards. Its outputs are
`migration_bastion_instance_id` and `db_address`.

You reach the database through it, from the single server, with port forwarding:

```bash
aws ssm start-session --target "$(terraform output -raw migration_bastion_instance_id)" \
  --document-name AWS-StartPortForwardingSessionToRemoteHost \
  --parameters host="$(terraform output -raw db_address)",portNumber=5432,localPortNumber=15432
```

That needs the AWS CLI and the Session Manager plugin on the machine you run it
from — the single server is simplest, since it already has the data. Leave it
running in its own terminal for as long as you need the database.

## 4. Phase A — build AWS beside the server (a week before)

Nothing in this phase touches the live site.

### 4.1 AWS foundations

Follow the production deployment guide **Steps 1–2**: the AWS account, billing
alarms, the Terraform state bucket, the GitHub deploy role. Then:

- **Region.** Pick the one you will stay in (`eu-west-1` is the default; `af-south-1`
  Cape Town is nearer West and Southern Africa — check every service the stack
  uses is offered there before choosing it).
- **DNS.** The Terraform expects a Route 53 hosted zone (`route53_zone_id`).
  Keep **Cloudflare** as the real DNS host — the cutover is then one record in
  Cloudflare, reversible in seconds. Create a Route 53 hosted zone for the domain
  anyway (about $0.50 a month): Terraform writes its records there harmlessly,
  and you copy the certificate-validation records into Cloudflare by hand (§4.3).

### 4.2 Variables for a migration

In `terraform.tfvars` (never committed), set the smallest sizes and the carried
secrets:

```hcl
domain_name            = "app.yourdomain.com"     # exactly PUBLIC_WEB_URL's host
route53_zone_id        = "Z…"                     # the non-authoritative zone from §4.1
existing_data_encryption_key = "<the ESCROWED key — the same as the server's>"
existing_auth_secret         = "<the server's AUTH_SECRET>"   # optional
enable_migration_bastion     = false              # true only in Phases B and C
api_desired_count      = 0                        # nothing runs until the data is in
web_desired_count      = 0
worker_desired_count   = 0
paystack_secret_key    = "<the same live key as the server>"
email_api_key          = "<the same key>"
```

Take the escrowed key from the **escrow**, then compare it with the server's
(`sms key-fingerprint` on the server, and the fingerprint written on the escrow
note). If those three disagree, stop and resolve it before going further.

### 4.3 Apply

```bash
cd infrastructure/terraform
terraform init
terraform plan -out plan.tfplan     # read it: no "destroy" of anything existing
terraform apply plan.tfplan
```

The certificate for CloudFront is requested in `us-east-1` and validated by DNS.
Terraform writes the validation records into the Route 53 zone, which nobody
asks; so copy them into **Cloudflare**: `terraform state show
'aws_route53_record.cert_validation["app.yourdomain.com"]'` gives the name and
value — add a **CNAME** in Cloudflare with **Proxy status: DNS only**. Apply then
completes once the certificate is issued (up to 30 minutes).

### 4.4 Build the images into ECR

Run the **Deploy** workflow for the commit the server is running (`sms status` on
the server shows it). With every service at 0 tasks, it builds and pushes the
images and runs the migrate task against the **empty** RDS database. That is fine:
you will replace that database in Phase B. Confirm the images exist in ECR with
the commit's tag.

### 4.5 Copy the files, the first time

Uploaded files are copied from R2 to the S3 documents bucket with `rclone`, from
any machine with Docker. Create `rclone.conf`:

```ini
[r2]
type = s3
provider = Cloudflare
access_key_id = <an R2 token with READ on maestro-documents>
secret_access_key = <…>
endpoint = https://<account id>.r2.cloudflarestorage.com

[s3]
type = s3
provider = AWS
env_auth = false
access_key_id = <an IAM user/role key with write on the documents bucket only>
secret_access_key = <…>
region = eu-west-1
server_side_encryption = aws:kms
```

Then:

```bash
docker run --rm -v "$PWD/rclone.conf:/config/rclone/rclone.conf:ro" rclone/rclone:1.68 \
  copy r2:maestro-documents s3:<documents bucket name> --checksum --transfers 16 --progress
```

`copy` never deletes at the destination. This first pass moves the bulk; the
second, at cutover, moves only what changed since. Note how long it took.

## 5. Phase B — the rehearsal (two or three days before)

**Do not skip the rehearsal.** It is the only way to learn how long the cutover
takes and what your setup does that this runbook did not foresee. The live site
keeps running throughout.

1. Turn the bastion on: `enable_migration_bastion = true`, `terraform apply`.
2. On the single server, take a fresh local backup and open the tunnel to RDS
   (§3.2, in a second terminal):

```bash
sms backup --local-only --label rehearsal
```

3. Create the application's database role on RDS **before** restoring, so the
   dump's grants apply. Its password is the one Terraform generated:

```bash
APPPW=$(aws secretsmanager get-secret-value --secret-id sms-prod/db-app-password --query SecretString --output text)
MIGRATE=$(aws secretsmanager get-secret-value --secret-id sms-prod/db-migrate-url --query SecretString --output text)
TARGET=$(echo "$MIGRATE" | sed -E 's#@[^/]+/#@localhost:15432/#')     # through the tunnel
docker run --rm -i --network host postgres:16-alpine psql "$TARGET" -v ON_ERROR_STOP=1 <<SQL
DROP SCHEMA public CASCADE; CREATE SCHEMA public;        -- the empty schema the first migrate made
DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='major_user')
  THEN EXECUTE format('CREATE ROLE major_user LOGIN PASSWORD %L', '$APPPW'); END IF; END \$\$;
GRANT CONNECT ON DATABASE sms TO major_user;
GRANT USAGE ON SCHEMA public TO major_user;
SQL
```

4. Restore the dump into RDS through the tunnel:

```bash
DUMP=$(ls -t /var/backups/maestro/*-rehearsal.dump | head -1)
docker run --rm -i --network host postgres:16-alpine \
  pg_restore --no-owner --dbname="$TARGET" < "$DUMP" 2> restore.log
grep '^pg_restore: error:' restore.log || echo "no restore errors"
```

Some lines about the `public` schema or extensions owned by `rdsadmin` are
expected; any line beginning `pg_restore: error:` about a **table, policy,
function or grant** is not — stop and resolve it.

5. **Verify.** Writes continue on the live server during a rehearsal, so the row
   counts of busy tables will differ by a little — that is the only acceptable
   difference here, and the reason the real cutover happens in maintenance mode:

```bash
SOURCE_CONTAINER=$(docker ps -q --filter label=com.docker.compose.service=postgres --filter label=com.docker.compose.project=sms) \
TARGET_URL="$TARGET" /opt/maestro/infrastructure/scripts/migration-verify.sh
```

Everything else — migrations, row-level security, every policy, every grant,
functions, triggers and the **encryption-key fingerprint** — must say `PASS`.

6. Run the migrate task (the Deploy workflow, or its `run-task` step by hand) so the
   AWS side applies anything it considers missing and re-seeds permissions. It
   must exit 0.
7. Scale up for a private test: set `api_desired_count = 1`, `web_desired_count = 1`,
   `worker_desired_count = 1`, apply. Watch the worker's log for
   `[key-check] encryption key matches this database.` — if you see *"not the key
   this database was encrypted with"*, §3.1 has not taken effect: stop.
8. Test **without** touching public DNS: on your laptop, add a hosts-file line
   mapping `app.yourdomain.com` to one of the CloudFront distribution's addresses
   (`dig +short <distribution>.cloudfront.net`), then sign in, open a pupil's
   record, open a payslip (proves decryption), download a document (proves the
   file copy), and run `infrastructure/scripts/go-live-rehearsal.sh` against it.
   Remove the hosts line afterwards.
9. Scale back to 0, write down the time each step took, and fix anything that
   surprised you — in this runbook too.

The rehearsal's database is thrown away at the start of the cutover (step 4 of §6
drops the schema again), so nothing written during testing survives.

## 6. Phase C — the cutover (the window)

**Choose the window:** a weekend evening or a school holiday, at least two hours,
announced to schools a week ahead (in-app announcement and email) and again the
day before. Have the rehearsal timings in front of you.

**The day before:** lower the TTL of the app's DNS record in Cloudflare to the
minimum (Auto/60 s is fine when proxied; with the tunnel the record is proxied,
so this is mostly a formality). Run the second `rclone copy` (§4.5) so the final
one is small. Turn the bastion on.

**In the window, in this order:**

1. **Stop writes.** On the single server: `sms maintenance on`. From your phone,
   confirm the maintenance page shows. From now on nothing changes on the server;
   payment webhooks receive 503 and the gateways retry later.
2. **Wait two minutes** for any request already running to finish, then confirm
   the worker is idle: `sms logs worker` shows no job starting.
3. **Final backup** of the frozen database, kept locally and off-site:

```bash
sms backup --keeper
sms backup --local-only --label cutover
```

4. **Final file copy:** the `rclone copy` from §4.5 once more (only new files), then
   check — it must report **0 differences**:

```bash
docker run --rm -v "$PWD/rclone.conf:/config/rclone/rclone.conf:ro" rclone/rclone:1.68 \
  check r2:maestro-documents s3:<documents bucket name> --one-way --size-only
```

5. **Restore into RDS:** repeat §5 steps 3 and 4 with the `cutover` dump (the
   `DROP SCHEMA` clears the rehearsal's data).
6. **Verify — the gate.** With the source frozen, **every** check must pass,
   including every table's row count:

```bash
SOURCE_CONTAINER=… TARGET_URL="$TARGET" /opt/maestro/infrastructure/scripts/migration-verify.sh
```

`IDENTICAL in every respect checked. Safe to cut over.` — or you do not cut over.
If anything fails, go to §8 (abort).

7. **Migrate and start AWS:** run the migrate task (exit 0), then set the service
   counts to their real values (production deployment guide profile A: 2 / 2 / 1)
   and apply. Confirm the worker's key-check line says *matches*.
8. **Test on AWS before anyone else can see it**, through the hosts-file line
   (§5 step 8): sign in, a payslip, a document, a report card.
9. **Switch DNS.** In Cloudflare, edit the app's record: from the tunnel's
   `…cfargotunnel.com` CNAME to the CloudFront distribution's domain, **Proxy
   status: DNS only** (CloudFront is itself the CDN and holds the certificate; do
   not put Cloudflare's proxy in front of it). Within a minute or two, new requests
   reach AWS.
10. **Check from outside:** your phone on mobile data, a colleague elsewhere, and the
    uptime monitor turning green on the new address. Sign in as the owner.
11. **Payments:** the webhook URLs did not change (same domain). Make one small test
    payment and confirm it is recorded; check the operator's webhook inbox for any
    delivery that arrived during the window and was retried.
12. **Announce** the end of maintenance to schools.

Leave the single server **in maintenance mode, running**, as the fallback (§7).

## 7. Phase D — after the cutover

### 7.1 The first day

- Watch CloudWatch alarms, the operator console's **Background jobs** (every
  scheduled job should run on schedule) and the application error tracking.
- Confirm RDS automated backups are on and the AWS Backup plan exists
  (production deployment guide, backup step). Run the AWS restore drill in the
  backup runbook within the first week.

### 7.2 The point of no return

Once schools have written data on AWS, going back to the single server means
moving that data back — the same procedure in reverse (dump RDS through the
tunnel, restore on the server, verify, switch DNS back). Possible, but it is a
second migration. So:

- **Within the first hour, if something is badly wrong:** switch the Cloudflare
  record back to the tunnel, `sms maintenance off` on the server. Anything written
  on AWS in that hour is lost — note who did what, and re-enter it.
- **After that:** fix forward on AWS.

### 7.3 After a week

1. On the single server, take one last backup and keep it with the escrow:
   `sms backup --keeper` (it lands in R2 and Backblaze for 90 days) — and also download it to the
   company's archive.
2. Stop the server's timers and the stack, then delete the server at the provider:

```bash
sudo systemctl disable --now maestro-backup.timer maestro-drill.timer maestro-documents.timer
sms compose down        # NOT 'down -v' until the last backup is confirmed elsewhere
```

3. Delete the Cloudflare tunnel (Zero Trust → Tunnels), the server's GHCR read
   token, and the R2 token for `maestro-documents` (keep the bucket for 90 days as
   a second copy of the files, then delete it).
4. Turn the bastion off: `enable_migration_bastion = false`, apply.
5. Record in the escrow note: the date of the move, that the key is unchanged,
   and that it now also lives in AWS Secrets Manager.
6. Update `docs/PRODUCTION_DEPLOYMENT.md` and this runbook with anything the move
   taught you.

## 8. Aborting

At any step before the DNS switch (§6 step 9), aborting costs nothing:

1. On the single server: `sms maintenance off`. Schools are back on the server
   with every record intact — the server was never changed, only frozen.
2. On AWS: scale the services to 0 (`*_desired_count = 0`, apply). Leave the rest;
   it is reused next time.
3. Write down what failed, fix it, rehearse again (Phase B) before the next window.

After the DNS switch, see §7.2.

## 9. The things that have caught people out

| Trap | What happens | Guard |
|---|---|---|
| A new encryption key on AWS | The app refuses to start (correctly); data unreadable if forced | `existing_data_encryption_key` (§3.1, §4.2), the worker's key-check line, `migration-verify.sh` check 7 |
| Restoring with the dump's grants but no `major_user` role | Every grant fails; the app reads nothing | §5 step 3 creates the role first; verify check 5 |
| Restoring a dump taken with `--no-privileges` | Tables back, grants gone, "permission denied" everywhere | `backup.sh` keeps grants; the drill and verify both check |
| Writes during the final copy | Rows missing on AWS | Maintenance mode first; verify compares exact row counts |
| Postgres major versions differ | A dump from a newer client fails to restore | Both are 16; dump with the server's own client (`backup.sh` does) |
| Files not copied | Old documents 404 on AWS | Two `rclone copy` passes + `rclone check` = 0 differences |
| Cloudflare proxy in front of CloudFront | Certificate and cache confusion, doubled hops | DNS only (grey cloud) for the app record |
| Timetable generation over a timeout | A 504 while the work finishes on the server | An ALB waits 60 s by default and CloudFront has its own origin timeout; raising nginx's alone is not enough. Check both before the move, or generate a large school's timetable in parts |
| `PLATFORM_OWNER_PASSWORD` left set in tfvars | Every release resets the owner's password | Leave it empty for a migrated database |
| The bastion left on | An unused, unwatched access path | §7.3 step 4 |
| The second `rclone` run uses `sync` | Files deleted at the destination | Use `copy`, never `sync`, in this procedure |

## 10. Checklist

**Phase A** — [ ] tfvars with the
escrowed key, compared three ways · [ ] apply clean, certificate issued ·
[ ] images for the running commit in ECR · [ ] first file copy done.

**Phase B** — [ ] bastion on · [ ] restore with no errors · [ ] verify: all PASS
except row counts of busy tables · [ ] migrate task exit 0 · [ ] worker key-check
*matches* · [ ] hosts-file test: sign in, payslip, document, report card,
go-live rehearsal · [ ] timings written down · [ ] scaled back to 0.

**Phase C** — [ ] schools told twice · [ ] maintenance on, confirmed from a phone ·
[ ] final backup (off-site and local) · [ ] file check 0 differences ·
[ ] restore · [ ] **verify IDENTICAL** · [ ] migrate exit 0 · [ ] services up,
key matches · [ ] tested via hosts file · [ ] DNS switched · [ ] checked from
outside · [ ] test payment recorded · [ ] schools told.

**Phase D** — [ ] alarms quiet for 24 h · [ ] AWS restore drill done ·
[ ] after 7 days: last backup archived, server deleted, tunnel and tokens revoked,
bastion off · [ ] escrow note updated.
