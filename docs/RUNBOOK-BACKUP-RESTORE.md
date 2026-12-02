# Runbook — backup & restore

> **A backup you have never restored is not a backup.** This runbook exists to
> be *rehearsed*, not just read. The drill in §4 is the part that matters.

> **What the drill's RLS check does and does not cover.** It asserts row-level
> security on every table carrying a `schoolId`, with `ultimate_participant` as
> the one documented exemption. GLOBAL operator-owned tables — `plan_price`,
> `platform_fee_config`, `payment_channel_config` — have no `schoolId` and are
> correctly out of that scope: they are identical for every tenant and hold no
> tenant data. Adding a global table therefore needs no drill change; adding a
> TENANT table does, and the RLS coverage gate in `apps/api/test/rls.e2e-spec.ts`
> will fail first if you forget its policy file.

> Handling a live incident? Start with
> [`RUNBOOK-INCIDENT-RESPONSE.md`](RUNBOOK-INCIDENT-RESPONSE.md) — it triages the
> symptom and sends you back here only if a restore is genuinely the answer.

## 1. What is protected, and how

| Asset | Mechanism | Window | Where |
|---|---|---|---|
| Postgres (all tenant data) | RDS automated backups → point-in-time recovery | **14 days** | `infrastructure/terraform/rds.tf` (`backup_retention_period`) |
| Postgres (archival) | AWS Backup plan — weekly + monthly snapshots | **90 / 365 days** | `infrastructure/terraform/backup.tf` |
| Document Vault (S3: report cards, receipts, certificates) | Bucket **versioning** (undelete/overwrite recovery) + AWS Backup | versioning: indefinite; plan: 90 / 365 days | `s3.tf`, `backup.tf` |
| Postgres (self-hosted / compose) | `infrastructure/scripts/backup.sh` (logical `pg_dump`, **with grants**) | `BACKUP_RETENTION_DAYS`, default 14 | the single server runs it every hour and ships an encrypted copy to two companies (R2 and Backblaze B2) — see the single-server runbook §13 |
| Deletion safety | RDS `deletion_protection = true`, final snapshot on destroy | — | `rds.tf` |

Encryption: RDS storage and the S3 vault use the customer-managed KMS key; the
AWS Backup vault uses the same key. Logical dumps are **not** encrypted at rest
by `backup.sh` itself — on the single server, `server/backup-offsite.sh` encrypts
each one with `age` before it leaves the machine.

## 2. Taking a backup

### Managed (AWS)
Automatic. Nothing to run. Verify recovery points exist:

```bash
aws backup list-recovery-points-by-backup-vault --backup-vault-name sms-prod-vault
aws rds describe-db-instances --db-instance-identifier sms-prod-pg \
  --query 'DBInstances[0].LatestRestorableTime'
```

### Self-hosted / compose (and for drills)
```bash
# ALWAYS dump with a client whose major version MATCHES the server —
# PG_CONTAINER runs pg_dump inside the DB container to guarantee that.
PG_CONTAINER=sms-postgres-1 \
DATABASE_URL="postgresql://postgres:$POSTGRES_PASSWORD@localhost:5432/sms" \
  ./infrastructure/scripts/backup.sh /var/backups/sms
```

> **Version trap (real, and it bit us):** a newer `pg_dump` (17+) writes
> `SET transaction_timeout`, which a PG16 server **rejects on restore** — the
> dump looks fine and is unrestorable. `backup.sh` warns when the host client is
> newer than the server; `PG_CONTAINER` removes the risk entirely.

## 3. Restoring for real (incident)

### 3a. Point-in-time (RDS) — "we need the state from 09:40 today"
```bash
aws rds restore-db-instance-to-point-in-time \
  --source-db-instance-identifier sms-prod-pg \
  --target-db-instance-identifier sms-prod-pg-restored \
  --restore-time 2026-07-21T09:40:00Z \
  --db-subnet-group-name sms-prod-db-subnets \
  --no-publicly-accessible
```
Restores into a **new instance** — the live one is untouched. Point the app at it
only after verifying (§4 checks apply here too), by updating the
`DATABASE_URL` secret and rolling the ECS services.

### 3b. Archival (AWS Backup) — "we need last term"
Restore the recovery point from the vault (console or `aws backup
start-restore-job`), then verify before cutting over.

### 3c. Logical dump
The application's database role is a **server-level** object, not part of any
dump: create it FIRST, or every grant in the dump fails and the application can
read nothing. Then restore **with** the dump's grants (no `--no-privileges`):

```bash
psql "$TARGET_ADMIN_URL" -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='major_user')
  THEN EXECUTE format('CREATE ROLE major_user LOGIN PASSWORD %L', '$APP_DB_PASSWORD'); END IF; END \$\$;"
psql "$TARGET_ADMIN_URL" -c "GRANT CONNECT ON DATABASE sms TO major_user"
PG_CONTAINER=sms-postgres-1 \
  pg_restore --no-owner --dbname="$TARGET_URL" sms-….dump
```

> **This section used to say `--no-privileges`, and `backup.sh` dumped that way.**
> The result restored every table and every row-level-security policy and none
> of the 686 table grants the app role runs on: the first read was "permission
> denied for table invoice", and the API's start-up could not repair it, because
> it re-applies an RLS file only when that file's marker policy is missing — and
> the policies had come back. Measured on the local database: 686 / 7,156 / 5
> table / column / function grants live, 0 after the documented restore. Dumps
> taken before the fix carry no grants; the drill now FAILS them by name.

Then prove it with `infrastructure/scripts/migration-verify.sh` (source =
where the dump came from, if it still exists) — it compares row counts,
migrations, policies, grants, functions, triggers and the encryption-key
fingerprint, and fails on any difference.

### 3d. Document Vault object
Versioning is on: recover a deleted/overwritten object by restoring the prior
version (`aws s3api list-object-versions` → `copy-object` from the version id).

## 4. The drill — proving a backup is restorable

`infrastructure/scripts/restore-drill.sh` restores a dump into a **throwaway
scratch database** and asserts five things, failing loudly on any:

1. `pg_restore` completes with **no errors** (catches the version trap above).
2. The expected tables exist and carry rows (`school` is non-empty).
3. **Row-level security is still enabled on every tenant table** — a restore
   that silently lost RLS would be a catastrophic, invisible regression.
   (`ultimate_participant` is the one documented exemption — cross-tenant by
   design, no PII.)
4. **The app role's grants came back with the data** (the drill restores with
   them and no longer grants anything itself — a drill that granted the access
   it then tested is how a grant-less restore passed), and the app role **can
   read its own school's rows**.
5. **Tenant isolation actually holds in the restored copy**: the app role, with
   tenant A's GUC set, sees zero of tenant B's rows.

```bash
PG_CONTAINER=sms-postgres-1 \
ADMIN_URL="postgresql://postgres:$POSTGRES_PASSWORD@localhost:5432/postgres" \
APP_ROLE_PASSWORD="$APP_DB_PASSWORD" \
  ./infrastructure/scripts/restore-drill.sh /var/backups/sms/sms-….dump
```

Exit code 0 = the backup is restorable and safe. The scratch database is dropped
automatically (`KEEP_SCRATCH=1` to keep it for inspection).

### Cadence (do not skip)
| When | What |
|---|---|
| **Monthly** | Run the drill against the latest dump. Record the date + result. |
| **Quarterly** | Do a full §3a point-in-time restore into a scratch RDS instance; run the drill's checks against it; delete the instance. |
| **After any schema migration that adds a tenant table** | Run the drill — check 3 catches an RLS file that was never applied. |
| **Before any destructive maintenance** | Take a fresh dump and drill it. |

## 5. What is NOT covered

- **Redis** (cache, queues, rate-limit counters) is deliberately not backed up —
  it is derivable state. A cold Redis costs a warm-up, not data.
- **Secrets** live in AWS Secrets Manager (its own versioning); rotating or
  losing `AUTH_SECRET` invalidates sessions. `DATA_ENCRYPTION_KEY` is different
  in kind — see §6.
- Logical dumps are unencrypted at rest unless you encrypt the destination.

## 6. The encryption key — the one thing a database backup cannot restore

`DATA_ENCRYPTION_KEY` encrypts medical records, salaries, payslips, staff bank
details and loan figures. **A database backup holds the same ciphertext**, so
restoring one does nothing for a lost key: without the exact original value that
data is unreadable for good. It is not a credential that can be reissued.

### What protects it
| Layer | What it does |
|---|---|
| **The application refuses a wrong key** | The database records a fingerprint of the key it was encrypted with (`encryption_key_check`). The worker and the API compare at every start and **exit** on a mismatch, naming this section. The worker stamps the fingerprint once, and only after proving the key reads data already stored. |
| **A value that cannot be decrypted is an error** | Never an empty string: a salary read with the wrong key is a failure, not a salary of zero. |
| **Terraform cannot regenerate it** | `random_id.data_encryption_key` carries `prevent_destroy`; a plan that would replace it fails. |
| **A deleted secret is recoverable for 30 days** | `aws secretsmanager restore-secret --secret-id <name>/data-encryption-key`. |
| **Escrow** | A copy held OUTSIDE AWS — below. This is the only layer that survives the loss of the AWS account or the Terraform state. |

### Escrow — do this once at go-live, and after any rotation
1. Read the key, to a file, on a machine you trust (never into a shell argument or a chat):
   `aws secretsmanager get-secret-value --secret-id <name>/data-encryption-key --query SecretString --output text > key.txt`
2. Store `key.txt` in **two** places that do not depend on AWS or on each other —
   for example an offline password manager held by the owner, and a sealed copy
   with a second named person. Record WHERE (not the key) in the ops log.
3. Record its fingerprint beside it: `cat key.txt | node infrastructure/scripts/key-fingerprint.mjs`
4. Shred the working copy: `shred -u key.txt`.

### Verify the escrow — quarterly, with the restore drill
```bash
cat /path/to/escrowed-key | node infrastructure/scripts/key-fingerprint.mjs
psql "$DATABASE_MIGRATE_URL" -Atc 'SELECT fingerprint FROM encryption_key_check'
```
The two lines must be identical. If they are not, the escrowed copy is NOT this
database's key: fix the escrow now, while the live secret still exists.

### The application will not start: "not the key this database was encrypted with"
The configured key differs from the one the data was written with. **Do not
generate a new key, and do not delete the fingerprint to make the error go
away** — that turns a failed deploy into permanent data loss.
1. Was the secret changed? Secrets Manager keeps previous versions:
   `aws secretsmanager list-secret-version-ids --secret-id <name>/data-encryption-key --include-deprecated`,
   then restore the earlier one (`update-secret-version-stage`). Check each
   candidate with `key-fingerprint.mjs` against the stored fingerprint first.
2. Otherwise restore from escrow: `put-secret-value` with the escrowed key, after
   the same fingerprint check.
3. Redeploy (worker first). Nothing was written under the wrong key, because
   neither process started.

### Deliberate rotation
There is no in-place rotation. A new key requires RE-ENCRYPTING every encrypted
column under it first; only then, in the same maintenance window, remove the
stored fingerprint with the privileged role
(`DELETE FROM encryption_key_check;`) and start the worker, which re-proves the
new key against the data before recording it. Then repeat the escrow.

