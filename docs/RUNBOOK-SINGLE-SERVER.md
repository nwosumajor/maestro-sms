# Runbook — running MAESTRO-SMS on one server

> **Who this is for.** Whoever runs the platform while it lives on a single rented
> server, before the move to AWS. It assumes you can use a terminal and SSH; it
> does not assume you know Docker, Postgres or Cloudflare. Every command is meant
> to be copied exactly.
>
> **The one rule above all others.** The database is encrypted with
> `DATA_ENCRYPTION_KEY`. Lose that key and every salary, payslip, bank detail and
> medical record in the database is gone for good — and every backup with it,
> because backups hold the same encrypted values. §3 is not optional, and it
> comes before anything is switched on.

## 1. What you are building

One server runs the whole platform in containers, exactly as the local
development stack does, with production settings layered on top:

| Piece | Where it runs | What it does |
|---|---|---|
| Cloudflare | Cloudflare's network | Holds the HTTPS certificate, absorbs attacks, hides the server's address |
| Cloudflare Tunnel (`cloudflared`) | A container on the server | Connects **outward** to Cloudflare; the only way in from the internet |
| nginx | A container | Routes requests, restores each visitor's real IP, serves the maintenance page |
| Web (Next.js) | A container | The pages people see |
| API (NestJS) | A container | The application; runs database migrations when it starts |
| Worker | A container | Every scheduled job and every privileged operation |
| Postgres 16 | A container, data on the server's disk | The database |
| Redis 7 | A container | Queues, caches, rate limits |
| Cloudflare R2 | Cloudflare | Uploaded files: report cards, documents, logos, recordings |
| Cloudflare R2 (second bucket) | Cloudflare | Encrypted database backups, every hour |
| Backblaze B2 | Backblaze — a different company | A second copy of every encrypted backup, and every uploaded file (nightly) |

**Where the backups live, and why there are two.** The server keeps two days of
backups on its own disk for a quick undo, and those die with it. The backups that
matter are sent **every hour** to two places run by two different companies:
Cloudflare R2 and Backblaze B2. If the server is lost, both survive. If the
Cloudflare account is lost (suspended, taken over, an unpaid card), the Backblaze
copy survives. The Backblaze key can add files but cannot delete them, so
neither can anyone who breaks into the server. It *can* hide a file, and
Backblaze keeps a hidden file for 30 days before removing it, so a hide is undone
within that month (§15). The R2 token *can* delete: Cloudflare offers no add-only
token, and that is the other reason for the second copy.

**How far back you can go.** Any hour of the last 7 days; any six-hour point of
the last 90 days; the start of any month of the last 2 years; the start of any
year of the last 7. A mistake nobody notices for a whole term (a wiped fee
ledger, an import that overwrote pupils' records) can still be undone. Uploaded
files are copied to Backblaze every night, so they too are at two companies.

**This is backup, not failover.** If the server goes down, the site is down
until a new one is built from those backups (§13.3, about one to two hours). At
most about an hour of work is lost. Keeping the site up through a server failure
needs a second server running all the time; that is what the move to AWS brings.

**No web port is open on the server.** Docker writes the ports it publishes
straight into the kernel's firewall tables *ahead of* Ubuntu's own firewall, so a
rule like "allow 443 only from Cloudflare" silently allows it from everyone. The
tunnel removes the question: nothing is published, so there is nothing to
misconfigure. The only open port is SSH.

**The same code runs here and on AWS.** The images are built by CI from a commit
on `main` (`.github/workflows/images.yml`) and the server only ever runs an image
tagged with that commit. When you move to AWS (see the AWS migration runbook) the
database and files are copied across and nothing about the application changes.

### What this costs, roughly

Check current prices before you buy; they change.

| Item | Typical choice | Approx. per month |
|---|---|---|
| Server, 4 vCPU / 8 GB RAM / 80+ GB SSD | Hetzner CPX31 or CCX13, DigitalOcean, Vultr | $15–50 |
| Cloudflare (DNS, tunnel, protection) | Free plan | $0 |
| Cloudflare R2 storage | ~10 GB of files and backups | $0–2 (first 10 GB free) |
| Backblaze B2 | The second copy of the backups and of uploaded files | $0–2 (first 10 GB free, then about $6 per TB) |
| Uptime and backup alerts | healthchecks.io free plan + an uptime monitor | $0 |
| Email sending | Resend or Postmark | $0–20 |
| **Total** | | **about $20–75** |

Compare roughly $150–300 a month for the AWS setup before any school signs up.

### When to stop and move to AWS

Move when any of these is true for more than a few weeks (§17 has the detail):
CPU above 70% at school hours; the database larger than half the disk; more than
about 40–60 active schools; a school's contract asks for high availability; or a
single server's downtime during an outage has become commercially unacceptable.

## 2. Accounts to have ready

Collect these before you start. Use the company's email, not a personal one, and
turn on two-factor authentication everywhere.

1. **A server provider account** (Hetzner, DigitalOcean or Vultr).
2. **Cloudflare**, with your domain added and its nameservers switched to
   Cloudflare. Wait until the dashboard says the domain is **Active**.
3. **Cloudflare R2** enabled on that account (it asks for a payment card even on
   the free tier).
4. **GitHub** access to the repository, to create a read-only package token.
5. **Backblaze B2** (backblaze.com → B2 Cloud Storage), for the second copy of
   the uploaded files and
   the backups. A different company from Cloudflare on purpose.
6. **healthchecks.io** (free), for backup alerts.
7. **An email provider** (Resend or Postmark) with your sending domain verified
   (SPF, DKIM and DMARC records added in Cloudflare DNS).
8. **A password manager** the company controls (1Password, Bitwarden), for the
   escrow in §3.

## 3. Secrets and the escrow — do this first

### 3.1 Generate the secrets

On your own laptop (not the server), generate each value once:

```bash
openssl rand -base64 32   # DATA_ENCRYPTION_KEY  — never changes, ever
openssl rand -base64 48   # AUTH_SECRET
openssl rand -hex 24      # POSTGRES_PASSWORD
openssl rand -hex 24      # APP_DB_PASSWORD
openssl rand -hex 24      # REDIS_PASSWORD
openssl rand -hex 24      # METRICS_TOKEN
age-keygen -o backup-key.txt   # the backup encryption key pair
```

`age-keygen` prints a **public key** (`age1…`) — that goes on the server as
`BACKUP_AGE_RECIPIENT`. The file `backup-key.txt` holds the **private key** and
must never be put on the server: it is what decrypts backups, and keeping it off
the server means a stolen backup reveals nothing.

### 3.2 Escrow them — two places, before first start

Put these in **two** places that do not share a failure:

1. The company password manager: one secure note named **"MAESTRO-SMS production
   secrets"** holding `DATA_ENCRYPTION_KEY`, `AUTH_SECRET`, all the passwords, and
   the full contents of `backup-key.txt`.
2. An offline copy: printed and sealed in an envelope kept somewhere physically
   secure (a safe, a bank deposit box), or an encrypted USB stick kept likewise.

Also record the key's **fingerprint** — a value derived from the key that
identifies it without revealing it. Once the server is set up, `sms
key-fingerprint` prints it; write the first 16 characters on the escrow note.
Every quarter you compare (§11.4): if the fingerprint in the escrow and on the
server ever differ, stop and find out why before anything else happens.

### 3.3 What must never happen

- **Never generate a new `DATA_ENCRYPTION_KEY` for an existing database.** The
  application refuses to start with a key that is not the one the database was
  written with — the refusal is the protection, not a bug to work around.
- **Never overwrite the settings file.** Always `cp -n` (no clobber); copy it aside
  before any edit (§7.3).
- **Never paste a secret into a chat, a ticket, an email or a commit.**
- **Never set `SEED_DEMO_DATA=true`.** It creates public demo logins with a
  published password. `sms env-check` refuses it.

## 4. Setting up the server

### 4.1 Create it

1. In your provider, create a server: **Ubuntu 24.04 LTS**, 4 vCPU / 8 GB RAM,
   at least 80 GB SSD, in the region nearest your schools that the provider
   offers (Frankfurt, Amsterdam or London for West Africa; Johannesburg where
   available).
2. Add **your SSH public key** during creation (`cat ~/.ssh/id_ed25519.pub` on
   your laptop; create one with `ssh-keygen -t ed25519` if you have none). Do not
   choose password login.
3. Turn on the provider's **automatic server snapshots / backups** if offered
   (usually +20% of the price). It is a second, independent safety net.
4. Note the server's IP address.

### 4.2 Get the code onto it

Log in as root the first time:

```bash
ssh root@SERVER_IP
apt-get update && apt-get install -y git
git clone https://github.com/nwosumajor/maestro-sms.git /opt/maestro
```

The repository is private, so `git clone` will ask for credentials: use your
GitHub username and a **fine-grained personal access token** with *read-only*
access to this one repository (GitHub → Settings → Developer settings →
Fine-grained tokens). Do not store it on the server afterwards.

### 4.3 Run the bootstrap

Still as root, with **your** public key in the variable:

```bash
cd /opt/maestro/infrastructure/server
ADMIN_SSH_KEY="ssh-ed25519 AAAA…your key… you@laptop" ./bootstrap.sh
```

It creates the `maestro` operator account, turns off root login and password
login, enables the firewall (SSH only), fail2ban and automatic security updates,
adds swap, installs Docker, `age` and the `sms` command, and installs the backup
and drill timers (not yet started). Read its output; it stops with an explanation
if anything is wrong.

### 4.4 Log in as the operator from now on

Open a **new** terminal before closing the root one, and check you can get in:

```bash
ssh maestro@SERVER_IP
sms help
```

If that works, close the root session. From here on you never log in as root;
`sms` and `sudo` cover everything.

## 5. Cloudflare

### 5.1 Create the tunnel

1. Cloudflare dashboard → **Zero Trust** → **Networks** → **Tunnels** → **Create a
   tunnel** → **Cloudflared** → name it `maestro-prod`.
2. On the install screen, choose **Docker** and copy only the **token** (the long
   string after `--token`). That is `CLOUDFLARE_TUNNEL_TOKEN`. Do not run the
   command it shows — the stack runs `cloudflared` itself.
3. **Public hostname**: subdomain `app` (or whatever you chose), your domain,
   **Type** `HTTP`, **URL** `nginx:80`. Save.

The public hostname creates the DNS record for you. It will show as down until
the first deploy (§9).

### 5.2 Settings that matter

In the Cloudflare dashboard for your domain:

| Setting | Value | Why |
|---|---|---|
| SSL/TLS → Edge Certificates → **Always Use HTTPS** | On | Nobody reaches the site over plain HTTP |
| SSL/TLS → Edge Certificates → **Minimum TLS Version** | 1.2 | Old, broken protocols refused |
| Security → Bots → **Bot Fight Mode** | **Off** | It blocks payment webhooks (Paystack, Stripe) and the mobile-money callbacks, and nothing tells you |
| Caching → Configuration → Caching Level | Standard | |
| Rules → Cache Rules | Add: if URI path starts with `/api/` → **Bypass cache** | Account data must never be cached |
| Security → WAF → Rate limiting (free: one rule) | `/api/auth/` paths, 30 requests per 10 seconds per IP → Block | An extra layer in front of the app's own login limit |

**The 100-second limit.** Cloudflare's free plan stops waiting for an answer after
100 seconds and shows the visitor an error page (status 524). One action can take
longer: generating the timetable for a very large school (about 110 seconds was
measured for 60 classes). If it happens, the generation still finishes on the
server — tell the school to reload the timetable page rather than press Generate
again. For the largest schools, generate it class group by class group.

## 6. Cloudflare R2 — files and backups

### 6.1 Two buckets

R2 → **Create bucket**, twice:

- `maestro-documents` — every uploaded file. Location: Automatic.
- `maestro-backups` — encrypted database backups only.

### 6.2 Two tokens, each for one bucket

R2 → **Manage R2 API tokens** → **Create API token**:

1. Name `maestro-documents-rw`, permission **Object Read & Write**, *apply to
   specific bucket*: `maestro-documents`. Copy the **Access Key ID** and **Secret
   Access Key** into `STORAGE_ACCESS_KEY_ID` / `STORAGE_SECRET_ACCESS_KEY`.
2. Name `maestro-backups-rw`, **Object Read & Write**, bucket `maestro-backups`
   only. Copy into `BACKUP_ACCESS_KEY_ID` / `BACKUP_SECRET_ACCESS_KEY`.

Two tokens because the application's credentials must never be able to delete a
backup: if the application were compromised, the backups would survive. The
backup token itself **can** delete (R2 has no add-only permission), which is why
§6.5 keeps a second copy elsewhere with a key that cannot.

Copy the **S3 endpoint** shown on the token page
(`https://<account id>.r2.cloudflarestorage.com`) into `S3_ENDPOINT`.

### 6.3 Let browsers upload to the documents bucket (CORS)

Parents and teachers upload straight from the browser to the bucket. Without
this rule every upload fails, and only in the browser. `maestro-documents` →
**Settings** → **CORS Policy** → **Add CORS policy**:

```json
[
  {
    "AllowedOrigins": ["https://app.yourdomain.com"],
    "AllowedMethods": ["GET", "PUT"],
    "AllowedHeaders": ["*"],
    "MaxAgeSeconds": 3000
  }
]
```

Use your real `PUBLIC_WEB_URL`, exactly (scheme included, no trailing slash).

### 6.4 How long backups are kept off-site

A backup is taken every hour. Every sixth one is a **keeper**, kept for 90 days
with an encrypted copy of the settings file beside it; the others are **hourly**
copies, kept for 7 days. The first keeper of each month is also stored under
`monthly/` (kept 2 years) and the first of each year under `yearly/` (kept 7
years: about how long financial and payroll records must be kept). So you can go
back to any hour of the last week, any six-hour point of the last three months,
the start of any month of the last two years, and the start of any year of the
last seven.

`maestro-backups` → **Settings** → **Object lifecycle rules** → add five rules:

| Prefix | Delete objects after |
|---|---|
| `postgres/` | 90 days |
| `config/` | 90 days |
| `hourly/` | 7 days |
| `monthly/` | 730 days |
| `yearly/` | 2555 days |

That is about 360 keepers, 168 hourly copies, 24 monthly and 7 yearly. While the
database is small, that stays within the free tier.

**Never add a lifecycle rule to `maestro-documents`.** It would delete schools'
files.

**The long-term copies hold personal data for years**, including about pupils
whose records a school later erases. That is lawful as a backup kept for a
stated purpose (restoring after a loss; financial records the law requires), but
it must be in the privacy notice schools are given, and a restore from an old
backup must re-apply every erasure made since (§13.2). If your legal advice is
to keep them for less, shorten the `monthly/` and `yearly/` rules here and in
§6.5; nothing on the server needs to change.

### 6.5 The second copy: Backblaze B2

This copy is what survives if the Cloudflare account does not. It holds exactly
the same encrypted files, under the same names.

1. **Create the bucket.** Backblaze → B2 Cloud Storage → **Buckets** → **Create a
   Bucket**. Name: something unique such as `maestro-backups-<company>` (bucket
   names are global across all Backblaze customers). Files: **Private**. Default
   encryption: **Enable**. Object Lock: leave off. When it is created, copy the
   bucket's **Endpoint** (it looks like `s3.eu-central-003.backblazeb2.com`).
   The region is fixed when the account is created. A region far from the
   server is better.

2. **How long files are kept.** On the bucket → **Lifecycle Settings** → **Use
   custom lifecycle rules**, and add six:

   | File name prefix | Days till hide | Days till delete |
   |---|---|---|
   | `postgres/` | 90 | 30 |
   | `config/` | 90 | 30 |
   | `hourly/` | 7 | 30 |
   | `monthly/` | 730 | 30 |
   | `yearly/` | 2555 | 30 |
   | `documents-encrypted/` | *(leave empty)* | 30 |

   *Days till delete* is counted from when a file is **hidden**, and it is 30, not
   1, on purpose: the server's key cannot delete a file but it can hide one, so
   30 days is how long a hide done by someone who broke in can still be undone.
   `documents-encrypted/` is never hidden by age; its rule only clears away a
   file 30 days after it is hidden (an erasure, §6.6) or replaced. (A bucket set
   up before December 2026 also has an old, UNENCRYPTED `documents/` folder; the
   server no longer writes to it. Delete it in **Browse Files** with the master
   key once `documents-encrypted/` is complete.)

3. **A key that can add files but not delete them.** The website's key form
   cannot make exactly this key, so use Backblaze's command-line tool on **your
   laptop**, once:

   ```bash
   pipx install b2                 # or: pip install --user b2
   b2 account authorize            # paste the MASTER application key ID and key when asked
   b2 key create --bucket maestro-backups-<company> maestro-server-backups \
       listBuckets,listFiles,readFiles,writeFiles
   b2 account clear                # forget the master key on this laptop
   ```

   It prints the new key's ID and the key itself, once. These go into
   `BACKUP2_ACCESS_KEY_ID` and `BACKUP2_SECRET_ACCESS_KEY`. **`deleteFiles` is
   deliberately missing.** Someone with this key (anyone who breaks into the
   server) can add files but cannot remove one. They can hide one, which the
   30-day rule in step 2 makes recoverable (§15). Older versions of the tool
   spell the commands `b2 authorize-account` and `b2 create-key`.

   The master key never goes on the server. Keep it in the password manager.

4. **The settings** (§7): `BACKUP2_BUCKET` is the bucket name, and
   `BACKUP2_ENDPOINT` is `https://` plus the endpoint from step 1. The bucket
   page shows it **without** `https://`; type it in, giving
   `BACKUP2_ENDPOINT=https://s3.eu-central-003.backblazeb2.com`. The region is
   read from the endpoint, and `sms env-check` refuses an endpoint it cannot
   read a region from (the first production backup failed on exactly this).
   Also add the passphrase the uploaded-file copy is encrypted with, without
   ever displaying it:

   ```bash
   echo "DOCUMENTS_COPY_PASSPHRASE=$(openssl rand -hex 32)" >> /opt/maestro/infrastructure/.env
   ```

   Generate it **once** and never change it: copies already made can only be
   read with the passphrase they were made with. You do not need to write it
   down separately — every keeper backup carries the settings file encrypted
   to the age key (§6.4), so the escrowed age key recovers it. `sms env-check`
   refuses a second copy with no passphrase, because the files would otherwise
   leave the server readable.

5. **Check it worked** after the first backup (§9.4): `sms status` shows a
   **Second copy** line with a time, and the bucket's **Browse Files** lists
   `postgres/`, `monthly/` and `yearly/` folders. After the first nightly copy
   of uploaded files, `documents-encrypted/` appears too, with scrambled
   folder and file names: that is the encryption working.

If you skip this section, `sms env-check` and every backup run warn that there is
no second copy. Backups still go to R2, but if the Cloudflare account is lost,
every backup and every uploaded file is lost with it.

### 6.6 Uploaded files: the nightly second copy

The files people upload (birth certificates, assignments, CVs, lesson
recordings) live in `maestro-documents`. Every night at about 03:40 UTC,
`copy-documents.sh` copies any file not yet copied to the Backblaze bucket
under `documents-encrypted/`, **encrypted on the way** (rclone crypt, contents
and names, with `DOCUMENTS_COPY_PASSPHRASE`), using the same add-only key as the
backups, then checks that every file in R2 is in the copy at the same size.
Backblaze holds the files but cannot read them. Nothing is ever removed from
the copy by the server. A file hidden in the copy is simply copied again the
next night.

The first run copies everything and can take hours; after that each night sends
only the day's new files. `sms copy-documents` runs it now. healthchecks.io: a
check called **documents**, period 1 day, grace 6 hours, its URL in
`HEALTHCHECK_DOCUMENTS_URL`.

**A file a school erases stays in the copy** until you remove it, because the
server's key cannot delete. Twice a year, and whenever a school's erasure must
be complete (a regulator's request, a parent's complaint), remove erased files
from the copy on **your laptop**, with Backblaze's master key and the R2
documents token (both from the escrow), using `rclone`:

```bash
# remotes defined only in this shell; nothing is saved to disk
export RCLONE_CONFIG_SRC_TYPE=s3 RCLONE_CONFIG_SRC_PROVIDER=Cloudflare RCLONE_CONFIG_SRC_REGION=auto
export RCLONE_CONFIG_SRC_ENDPOINT=https://<account id>.r2.cloudflarestorage.com
read -rs RCLONE_CONFIG_SRC_ACCESS_KEY_ID; read -rs RCLONE_CONFIG_SRC_SECRET_ACCESS_KEY
export RCLONE_CONFIG_SRC_ACCESS_KEY_ID RCLONE_CONFIG_SRC_SECRET_ACCESS_KEY
export RCLONE_CONFIG_DST_TYPE=s3 RCLONE_CONFIG_DST_PROVIDER=Other
export RCLONE_CONFIG_DST_ENDPOINT=https://s3.<region>.backblazeb2.com RCLONE_CONFIG_DST_REGION=<region>
read -rs RCLONE_CONFIG_DST_ACCESS_KEY_ID; read -rs RCLONE_CONFIG_DST_SECRET_ACCESS_KEY   # the MASTER key
export RCLONE_CONFIG_DST_ACCESS_KEY_ID RCLONE_CONFIG_DST_SECRET_ACCESS_KEY
# the crypt layer: DOCUMENTS_COPY_PASSPHRASE from the server's settings file
export RCLONE_CONFIG_ENC_TYPE=crypt RCLONE_CONFIG_ENC_REMOTE=dst:<bucket>/documents-encrypted
export RCLONE_CONFIG_ENC_FILENAME_ENCRYPTION=standard RCLONE_CONFIG_ENC_DIRECTORY_NAME_ENCRYPTION=true
read -rs P; export RCLONE_CONFIG_ENC_PASSWORD="$(printf %s "$P" | rclone obscure -)"; unset P
rclone sync src:maestro-documents enc: --size-only --dry-run   # lists what would go
rclone sync src:maestro-documents enc: --size-only             # removes it
```

The dry run must list only files that are gone from R2; if it lists anything
else, stop. Removed files are hidden, and deleted by the `documents/` rule 30
days later. Write the date in the privacy log.

## 7. The settings file

### 7.1 Create it

As `maestro`:

```bash
cd /opt/maestro/infrastructure
cp -n .env.production.example .env
chmod 600 .env
nano .env
```

Fill in every value. The template explains each one. The values that are easy to
get wrong:

- `PUBLIC_WEB_URL` — the exact address families use, `https://` and no trailing
  slash. Payment returns and every emailed link are built from it.
- `DATABASE_RETENTION_URL` — replace `<POSTGRES_PASSWORD>` with the real
  password. Left blank, every privileged background job silently does nothing.
- `PLATFORM_OWNER_PASSWORD` — set it for the **first** start only (§9.3).
- `EMAIL_FROM` — an address on the domain you VERIFIED with the provider, e.g.
  `MAESTRO-SMS <no-reply@majorgbn.com>`. The template's `example.com` placeholder
  is refused by the provider, so every email fails.
- `EMAIL_REPLY_TO` — where a reply goes, e.g. `support@majorgbn.com`. The sender
  is a no-reply nobody reads; without this, a parent answering a receipt writes to
  nobody. One address only — a malformed value stops the app from starting.

### 7.2 Check it

```bash
sms env-check
```

Fix every `FAIL`. Read every `WARN`. It checks, among other things, that the file
is private, that the encryption key really is 32 bytes, that neither the key nor
the auth secret is one of the values published in this repository, and that the
tunnel token is present. It prints the key's fingerprint — compare it with the
one in the escrow.

### 7.3 Changing it later

```bash
cp /opt/maestro/infrastructure/.env ~/env-before-$(date +%F)   # always, first
nano /opt/maestro/infrastructure/.env
sms env-check
sms deploy "$(cat /var/lib/maestro/current-tag)"              # applies the change
```

A deploy of the same tag recreates only the containers whose settings changed.

## 8. Letting the server pull images

The images live in GitHub's container registry and the repository is private, so
the server needs a token that can **only read packages**:

1. GitHub → Settings → Developer settings → **Personal access tokens (classic)** →
   new token, scope **`read:packages`** only, expiry one year (put the renewal in
   the calendar).
2. On the server, as `maestro`:

```bash
echo "THE_TOKEN" | docker login ghcr.io -u YOUR_GITHUB_USERNAME --password-stdin
```

It is stored in `~/.docker/config.json`, readable only by `maestro`.

## 9. The first deploy

### 9.1 Find the version to deploy

GitHub → **Actions** → **Server images**. The newest green run's summary says
`sms deploy <tag>` — the tag is the first 12 characters of the commit. If there
is no run yet, start one: **Run workflow** on `main`.

### 9.2 Deploy

```bash
sms deploy 32b1ab93c4d5     # the tag from the run summary
```

What happens, in order: the settings are checked; **every** image is pulled
before anything changes (a network failure here changes nothing); the containers
start; the API applies all database migrations and the seed (roles, permissions,
the platform organisation — never demo accounts); the worker records the
encryption key's fingerprint the first time; and the command waits until web,
API and database all answer. It prints `Deployed <tag>.` or explains what failed.

### 9.3 Secure the owner account

1. Open `PUBLIC_WEB_URL` in a browser. Sign in as `owner@sms.platform` with the
   `PLATFORM_OWNER_PASSWORD` you set.
2. **Account** → change the password to a new one from the password manager;
   enrol **two-factor authentication**.
3. On the server, remove the password from the settings file, then apply it:

```bash
cp /opt/maestro/infrastructure/.env ~/env-before-$(date +%F)
sed -i 's/^PLATFORM_OWNER_PASSWORD=.*/PLATFORM_OWNER_PASSWORD=/' /opt/maestro/infrastructure/.env
sms deploy "$(cat /var/lib/maestro/current-tag)"
```

While it is set, **every** deploy resets the owner's password to it.

### 9.4 Start the backups

```bash
sms backup                                   # the first one, now, watched: every "copy verified" line
sms copy-documents                           # the first copy of uploaded files
sudo systemctl enable --now maestro-backup.timer maestro-drill.timer maestro-documents.timer
systemctl list-timers 'maestro-*'            # all three listed with a next run time
sms drill                                    # prove the first backup restores
```

The setup script installs the timers but does not switch them on: one that ran
before the database existed would only fail and alert you. This step is what
starts them, and keeps them on after every reboot.

In healthchecks.io create three checks: **backup** with period 1 hour and grace
30 minutes, **drill** with period 7 days and grace 1 day, and **documents** with
period 1 day and grace 6 hours. Put their ping URLs in `HEALTHCHECK_BACKUP_URL`,
`HEALTHCHECK_DRILL_URL` and `HEALTHCHECK_DOCUMENTS_URL` (then redeploy the same
tag, §7.3). Set each check to email you and one other person.

### 9.5 Record the fingerprint

```bash
sms key-fingerprint
```

The `settings file` and `database` lines must be identical. Write the first 16
characters on the escrow note (§3.2).

## 10. Go-live checklist

Tick every line before the first school is invited. Each one has caught a real
failure somewhere.

- [ ] `sms status` — everything green, tunnel running, backup under 2 hours old,
      **Off-site R2** and **Second copy** both recent, **Files copy** and
      **Long-term** recorded, drill passed.
- [ ] The public site loads over HTTPS from a phone on mobile data (not your
      office network).
- [ ] Sign-in works; a wrong password five times is refused (rate limiting sees
      real IPs, not the tunnel's).
- [ ] **Upload** a document, then download it (proves R2 and the CORS rule).
- [ ] Request a **password reset** for a test account; the email arrives and its
      link opens `PUBLIC_WEB_URL` (proves email and the public URL).
- [ ] In Paystack's dashboard (Settings → API Keys & Webhooks), the webhook URL
      is `https://<your domain>/api/webhooks/paystack` — **not** `/api/sms/…`,
      which needs a signed-in session a gateway never has. A **test** payment on a
      test invoice is recorded (test keys first). Stripe, if used:
      `https://<your domain>/api/webhooks/stripe`. The full list of gateway URLs is
      in the production deployment guide, step 7.
- [ ] An outside uptime monitor (healthchecks.io, UptimeRobot or Better Stack)
      requests `https://<your domain>/api/public/plan-pricing` every 5 minutes and
      alerts two people. **Not** `/api/health`, which answers 200 with the API down.
- [ ] `sms maintenance on`, see the maintenance page from your phone,
      `sms maintenance off`.
- [ ] The escrow exists in two places and its fingerprint matches.

## 11. Routine operation

### 11.1 Every day (two minutes)

```bash
sms status
```

Look for anything red. Read any email from healthchecks.io or the uptime monitor
the moment it arrives. The operator console's **Background jobs** page shows any
scheduled job that has not run or reported failures.

### 11.2 Every week

- Read the drill result (`sms status` → *Last drill*). A failed drill is a SEV-2:
  the latest backup may not restore.
- `df -h /` — keep at least 25% free. If not, see §15 "Disk full".

### 11.3 Every month

1. Pick a quiet hour (Sunday evening).
2. `cat /var/run/reboot-required 2>/dev/null` — if it prints anything, security
   updates are waiting for a reboot: `sudo reboot`, wait two minutes, then
   `sms status`. The containers restart on their own.
3. `sms prune` — removes old images, keeping the current and previous versions.
4. Check that **both** backup buckets (R2 and Backblaze) list files from the last
   few hours, in `hourly/` and in `postgres/`, and this month's file in
   `monthly/`. In Backblaze, turn on **Show hidden files** once: nothing should be
   hidden apart from files past their age (§15 if anything else is).

### 11.4 Every quarter

1. **A full off-site restore test** (§13.4) on a throwaway server: the only test
   that proves the escrow, the backup key and the off-site copy all work together.
2. **Compare the key fingerprint** on the server (`sms key-fingerprint`) with the
   escrow note.
3. Review who has SSH access (`cat ~maestro/.ssh/authorized_keys`), the GitHub
   package token's expiry, the R2 tokens and the Backblaze key (`b2 key list
   --long` on your laptop: it must still lack `deleteFiles`).

## 12. Deploying a new version

```bash
sms deploy <new tag>
```

The command takes a backup before it changes anything (a new version may migrate
the database), pulls every image first, starts the new version and waits for it
to be healthy. Only then is it recorded as the current version; the old one
becomes the *previous* version.

If it fails, it says so and prints what to do. The recorded version is
unchanged, though some containers may already be on the new one. Read
`sms logs backend`, then either deploy a fixed version or put the previous one
back with `sms deploy <previous tag>`.

`sms deploy latest` is refused: a rollback needs an exact version to go back to.

### 12.1 Rolling back

```bash
sms rollback
```

It asks you to type the previous tag to confirm, then deploys it.

**When rolling back is the wrong move.** Rolling back returns the *code*; it does
not undo database changes. If the bad version ran a migration that the old code
cannot work with (a removed or renamed column), the old code will fail too.
Check the release notes or `git log` for files under
`packages/db/prisma/migrations/`. If there is one:

1. Do not roll back blindly. Prefer **fixing forward**: deploy a corrected version.
2. If you must go back in time, restore the pre-deploy backup the deploy took
   (§13.2) — it is in `/var/backups/maestro/` named `…-pre-deploy.dump` — and
   then deploy the previous tag. Anything written since that backup is lost, so
   this is a decision for the owner, not a reflex.

## 13. Backups and restores

**Which procedure?** Decide what you need back before touching anything.

| The situation | Use | Everyone's recent work lost? |
|---|---|---|
| Some records are wrong or deleted (one school, one class, one pupil); the rest is fine | §13.7 — recover them from a copy, beside the live data | **No** |
| The whole database is damaged (a bad migration, mass deletion); the server is fine | §13.2 (local backup) or §13.6 (older, off-site backup) | Yes — back to the backup's time |
| The server is gone, corrupted or compromised | §13.3 | Back to the newest off-site backup |
| One uploaded file is missing | §13.8 | No |
| You only want to look inside a backup | §13.5 | No |
| Proving the backups work | `sms drill` (weekly, automatic) and §13.4 (quarterly, by hand) | No |

**Rules for every procedure here:**
- **A decrypted backup holds every school's children's records in the clear.**
  Decrypt only on your laptop or the server, never on a shared machine. Delete
  it the moment you are finished (`shred -u <file>`), and never email or
  upload it anywhere.
- **Write it down as you go:** what you restored, from which file, when, and why.
  A restore is a privacy event; that note is your record of it.
- **Never bring back what a school erased.** Before restoring anything older than
  the last erasure, list the erasures since the backup's date (`/admin/privacy`
  and the audit log) and carry each one out again afterwards.
- **Keep the site up where you can.** Only §13.2, §13.3 and §13.6 need
  maintenance mode; the others run beside the live database.

### 13.1 What is protected, and where

| What | How | Where | Kept |
|---|---|---|---|
| The database | `pg_dump` every hour, and before every deploy | `/var/backups/maestro` on the server | Hourly ones 48 hours (`BACKUP_HOURLY_LOCAL_HOURS`), keepers 7 days (`BACKUP_RETENTION_DAYS`) |
| The database, encrypted (keepers) | Every sixth hourly dump, encrypted with `age` | R2 `maestro-backups/postgres/` **and** Backblaze `postgres/` | 90 days (lifecycle rules) |
| The database, encrypted (hourly) | Every other hourly dump | R2 `maestro-backups/hourly/` **and** Backblaze `hourly/` | 7 days |
| The database, encrypted (long-term) | The first keeper of each month, and of each year | R2 `maestro-backups/monthly/`, `yearly/` **and** Backblaze, same names | 2 years, 7 years |
| The settings file, encrypted | With each keeper | R2 `maestro-backups/config/` **and** Backblaze `config/` | 90 days |
| Uploaded files | R2 stores them redundantly | R2 `maestro-documents` | until deleted |
| Uploaded files, second copy | `copy-documents.sh` every night, checked file by file | Backblaze `documents-encrypted/` (encrypted) | until removed by hand (§6.6) |
| The whole server | Provider snapshots, if you turned them on | The provider | Their schedule |
| The keys | The escrow | Password manager + offline | For ever |

Each run reads back the size of every file it uploaded, at both companies. If
either copy fails, the run reports failure (healthchecks.io emails you) and the
next hour's run retries it as a keeper. A failure at one company does not stop
the copy to the other.

Redis is not backed up and does not need to be: it holds queues and caches, and
every scheduled job registers itself again when the worker starts.

**Backups include the database grants.** A backup taken without them restores
every table and policy but leaves the application's database user unable to read
any of it — the first page load fails with "permission denied". That was this
platform's documented behaviour until it was found and fixed, so the drill now
checks that the grants come back and that the application user can read its own
school's rows and none of another's.

### 13.2 Restoring on the same server (data damaged, server fine)

**Before restoring an OLD backup** (a monthly or yearly one, or any taken before
an erasure was carried out): list the erasures the platform has completed since
that backup's date (the privacy screen, `/admin/privacy`, and the audit log), and
carry each one out again once the restore is done. A restore must not bring back
a child's records that a school erased.

Use this when data was damaged or deleted and you need to go back to a backup.
Everything written after the backup is lost — decide that consciously.

```bash
sms maintenance on
ls -lt /var/backups/maestro | head              # pick the dump
DUMP=/var/backups/maestro/sms-YYYYMMDDTHHMMSSZ.dump
sms backup --local-only --label before-restore  # keep what you are replacing
PG=$(docker ps -q --filter label=com.docker.compose.service=postgres --filter label=com.docker.compose.project=sms)
sms compose stop backend worker frontend
docker exec $PG psql -U postgres -c "ALTER DATABASE sms RENAME TO sms_replaced_$(date +%Y%m%d)"
docker exec $PG psql -U postgres -c "CREATE DATABASE sms"
docker exec $PG psql -U postgres -d sms -c "GRANT CONNECT ON DATABASE sms TO major_user"
docker exec -i $PG pg_restore --no-owner -U postgres -d sms < "$DUMP"
sms deploy "$(cat /var/lib/maestro/current-tag)"
sms key-fingerprint                              # must match
```

Then check the data, and only then `sms maintenance off`. Keep
`sms_replaced_…` for a week, then drop it
(`docker exec $PG psql -U postgres -c "DROP DATABASE sms_replaced_…"`).

`pg_restore` must report no lines beginning `pg_restore: error:`. The role
`major_user` already exists on this server (roles belong to the database server,
not to one database), which is what lets the dump's grants apply.

### 13.3 Rebuilding after losing the server

Use this when the server is gone, corrupted or compromised.

1. Create a new server and complete §4 (create, clone, bootstrap).
2. On **your laptop**, download the newest backup and the newest settings file,
   and get the `backup-key.txt` from the escrow. The newest backup is the latest
   file in either `hourly/` or `postgres/`; compare the dates, since the newest
   is usually an hourly one. The settings file is the latest in `config/`. Take
   them from R2 (Cloudflare dashboard → R2 → `maestro-backups`). If Cloudflare is
   unavailable, take them from Backblaze (bucket → **Browse Files**, same names).
   Decrypt:

```bash
age -d -i backup-key.txt -o sms.dump sms-YYYYMMDDTHHMMSSZ[-hourly].dump.age
age -d -i backup-key.txt -o env     env-YYYYMMDDTHHMMSSZ.age
```

3. Compare the decrypted `env`'s `DATA_ENCRYPTION_KEY` with the escrow. They must
   be identical. If they are not, stop: use the escrow's.
4. Copy both to the new server, **delete them from your laptop**, and on the
   server:

```bash
scp sms.dump env maestro@NEW_SERVER_IP:/tmp/
ssh maestro@NEW_SERVER_IP
install -m 600 /tmp/env /opt/maestro/infrastructure/.env && shred -u /tmp/env
sms env-check
docker login ghcr.io -u YOUR_GITHUB_USERNAME     # §8
```

Choose the version to run: the one that was running on the old server if you
know it, otherwise the newest green **Server images** run (it can read any
database an older version wrote).

Because nothing is recorded yet, start only the database first:

```bash
TAG=<the version chosen above>
cd /opt/maestro/infrastructure
API_IMAGE=ghcr.io/nwosumajor/maestro-sms-api:$TAG WEB_IMAGE=ghcr.io/nwosumajor/maestro-sms-web:$TAG \
  docker compose --project-name sms --env-file .env -f docker-compose.yml -f docker-compose.prod.yml up -d postgres
PG=$(docker ps -q --filter label=com.docker.compose.service=postgres --filter label=com.docker.compose.project=sms)
docker exec -i $PG pg_restore --no-owner -U postgres -d sms < /tmp/sms.dump && shred -u /tmp/sms.dump
sms deploy $TAG
sms key-fingerprint
```

The database container creates the `major_user` role on its first start (from
`APP_DB_PASSWORD`), which is why the dump's grants apply. Then point the tunnel at
the new server: the token in the settings file already belongs to the tunnel, so
starting `cloudflared` on the new server is enough — **stop the old server first**
if it is still running anywhere, or two servers will share the tunnel.

If the **Cloudflare account** was lost too, the uploaded files must come back
from Backblaze: create a new `maestro-documents` bucket and token (§6.1–6.3),
then copy `documents-encrypted/` back into it with `rclone copy enc: src:<new bucket>`,
defining `enc:` exactly as in §6.6 — the passphrase is `DOCUMENTS_COPY_PASSPHRASE`
in the settings file you just recovered — and the copy's own key, which can read.

Finally start the timers (§9.4) and run `sms drill`.

### 13.4 The quarterly off-site restore test

Rent the cheapest server your provider has for an hour and follow §13.3 to the
point where `sms deploy` is healthy — but **without** the tunnel token (leave
`CLOUDFLARE_TUNNEL_TOKEN` as a dummy value so it cannot take over the real site).
Check with `sms status` and `sms key-fingerprint`, write down how long it took,
then delete the server. That time is your real recovery time. If any step failed,
fix the step or this runbook the same day.

### 13.5 Looking inside a backup (nothing is changed)

On **your laptop**, with `age`, `docker` and `backup-key.txt` from the escrow:

1. Download one file: Cloudflare dashboard → R2 → `maestro-backups`, or
   Backblaze → bucket → **Browse Files**. A database backup ends in `.dump.age`
   (folders `hourly/`, `postgres/`, `monthly/`, `yearly/`); a settings file is
   `config/env-….age`.
2. Decrypt and look:

```bash
age -d -i backup-key.txt -o sms.dump sms-YYYYMMDDTHHMMSSZ[-hourly].dump.age
docker run -d --name peek -e POSTGRES_PASSWORD=peek -p 127.0.0.1:5499:5432 postgres:16
sleep 8; docker exec -i peek pg_restore -l < sms.dump | head -40   # table of contents, no data
docker exec peek createdb -U postgres sms
docker exec -i peek pg_restore --no-owner --no-privileges -U postgres -d sms < sms.dump
docker exec -it peek psql -U postgres sms        # e.g. select id, name from school;
docker rm -f peek; shred -u sms.dump             # ALWAYS, when finished
```

Medical, salary, bank and saved-card fields still read as ciphertext: they are
encrypted by the application's `DATA_ENCRYPTION_KEY`, which this does not use.
The settings file decrypts to plain text with
`age -d -i backup-key.txt -o env env-….age` — every server secret is in it, so
`shred -u env` straight after reading it.

### 13.6 Restoring an older off-site backup on the same server

§13.2 restores a dump already on the server. For anything older (local copies
are kept 48 hours, keepers 7 days), bring the off-site copy to the server first:

```bash
# on your laptop: download the .dump.age as in §13.5 step 1, then
age -d -i backup-key.txt -o sms.dump sms-YYYYMMDDTHHMMSSZ.dump.age
scp sms.dump maestro@77.216.202.50:/tmp/sms.dump && shred -u sms.dump
```

Then follow **§13.2 exactly**, with `DUMP=/tmp/sms.dump`, and finish with
`shred -u /tmp/sms.dump` on the server. A monthly or yearly backup is old by
definition: the erasure rule above is not optional for it.

### 13.7 Getting back some records without rolling everyone back

The commonest real request ("a class's marks were deleted yesterday", "a pupil
was removed by mistake"). The live site keeps running. You restore the backup
into a **separate** database on the same server, read what you need from it, and
put it back — leaving everybody else's work since the backup untouched.

1. **Pick the backup** taken just *before* the damage (the audit log on
   `/admin/audit` says when it happened). Local ones: `ls -lt /var/backups/maestro`.
   Older: bring it over as in §13.6, then use `/tmp/sms.dump`.
2. **Check there is room** — the copy needs about as much disk as the live
   database: `df -h /` and `sms status`.
3. **Restore it beside the live one:**

```bash
DUMP=/var/backups/maestro/sms-YYYYMMDDTHHMMSSZ.dump      # or /tmp/sms.dump
PG=$(docker ps -q --filter label=com.docker.compose.service=postgres --filter label=com.docker.compose.project=sms)
docker exec $PG psql -U postgres -c "CREATE DATABASE sms_recover"
docker exec -i $PG pg_restore --no-owner --no-privileges -U postgres -d sms_recover < "$DUMP"
docker exec -it $PG psql -U postgres -d sms_recover
```

   `--no-privileges` means the application's own user cannot read it: only you,
   as `postgres`, can. The application never sees this database.
4. **Find what was lost.** Compare with the live database (`-d sms`). Always
   narrow by school first — every tenant table has a `schoolId`:

```sql
SELECT id, name FROM school WHERE name ILIKE '%<school>%';
-- e.g. the grades that exist in the backup and not live:
SELECT count(*) FROM grade WHERE "schoolId" = '<id>';
```

5. **Put it back** — in this order of preference:
   - **Re-enter it through the app** when it is a handful of rows. It is
     audited, checked and safe.
   - **Anything larger: ask for an engineer.** Copying rows between databases
     by hand skips the application's checks (approvals, balances, the audit
     log), and money or grades put back wrongly are worse than missing. The
     engineer writes a one-off script, runs it against a **copy** first, and
     records it in the audit log.
   - **Never copy rows of money** (payments, invoices, allocations, credit
     ledgers) back by hand: they are append-only on purpose. A lost payment is
     re-recorded as a new payment, with a note saying why.
6. **Remove the copy the same day** — it holds every school's records:

```bash
docker exec $PG psql -U postgres -c "DROP DATABASE sms_recover"
shred -u /tmp/sms.dump 2>/dev/null || true
```

### 13.8 Getting back one uploaded file

1. **Look in R2 first.** Uploaded files live in `maestro-documents`, and a
   file a school replaced or deleted may still be there. Cloudflare dashboard →
   R2 → `maestro-documents` → search the path. The database names the path: the
   document's row (table `document`, in `sms_recover` from §13.7 if the row was
   deleted too) carries it in its `storageKey` column.
2. **Otherwise, from the encrypted copy at Backblaze**, on your laptop. Define the
   remotes exactly as in §6.6 (`dst:` with the Backblaze key, `enc:` with
   `DOCUMENTS_COPY_PASSPHRASE` from the settings file), then:

```bash
rclone ls enc: | grep '<part of the path>'          # real names, decrypted
rclone copy 'enc:<full path>' ./restored/           # decrypted on arrival
```

3. Put it back in R2 at the **same path** (Cloudflare dashboard → **Upload**, or
   `rclone copy ./restored/<file> src:maestro-documents/<folder>/`), so the
   database's link to it works again. Then delete `./restored/`.

## 14. Maintenance mode

```bash
sms maintenance on     # everyone sees "We'll be back shortly" (HTTP 503)
sms maintenance off
```

Use it for restores, the AWS cutover, and anything that must not take writes
half-way through. Payment gateways receiving a 503 retry later, so a webhook that
arrives during maintenance is delivered again afterwards. `sms deploy` still
works while it is on, and checks health without going through it.

## 15. When something is wrong

Start with `sms status`, then `sms logs <service>`. Ctrl-C stops following logs.

| Symptom | Likely cause | What to do |
|---|---|---|
| Site unreachable, `sms status` all green | The tunnel's public hostname or DNS | Cloudflare → Zero Trust → Tunnels: the tunnel shows **Healthy**? The public hostname points to `nginx:80`? |
| `Tunnel … NOT running` | Bad or revoked token | `sms logs cloudflared`. Re-copy the token from the dashboard into the settings file, redeploy the same tag |
| Cloudflare error 1033 | The tunnel is not connected | As above |
| Visitors see the **"Oooppsie!"** page (status 503; preview it any time at `/__oops`), or Cloudflare error 502 | nginx up, web or API down. The Oooppsie page is nginx's own (`server/maintenance/oops.html`): it means nginx is fine and the app behind it is not. It reloads itself once the app answers. A Cloudflare-branded 502 instead means nginx or the tunnel is down too | `sms logs frontend`, `sms logs backend`; `sms restart` |
| A change to `nginx/nginx.prod.conf` is on the server but nginx behaves as before (`sms status`: **nginx config OLDER than … on disk**) | The file is mounted into nginx as a single file. `git pull` replaces it, and the running container keeps the OLD copy; `nginx -s reload` just re-reads that same old copy. Seen 2026-12-11 with the "Oooppsie!" page. `sms deploy` now detects this, tests the new file in a throwaway container and restarts nginx | `sms restart nginx` (a few seconds' interruption). A reload is NOT enough |
| Cloudflare error 502, yet web and API are healthy (`sms status`: **Public path … CANNOT reach the app**) | nginx is sending visitors to a container's OLD address. Seen 2026-12-10: a deploy recreated the containers in a different order and nginx, which looked `frontend` up once at start, sent every visitor to the worker for ~2.5 hours while the deploy said healthy. `nginx.prod.conf` now re-resolves (`resolve`) and `sms deploy` checks the path through nginx, so this should not recur | Restore service at once with `docker exec sms-nginx-1 nginx -s reload` (no downtime), then `sms logs nginx` for `connect() failed … upstream` and find out why the re-resolve did not happen |
| Cloudflare error 524 | A request took over 100 s | Usually timetable generation (§5.2): the work finished; reload |
| Deploy says the key was refused | `DATA_ENCRYPTION_KEY` is not this database's | Put the **escrowed** key back. Never generate a new one |
| Every login says "too many attempts" | Real client IPs not restored | Check `nginx.prod.conf` is mounted (`sms compose config | grep nginx.prod`) |
| Uploads fail in the browser only | R2 CORS rule | §6.3 — the origin must equal `PUBLIC_WEB_URL` exactly |
| No emails arrive | Provider key or sending domain | `sms logs worker | grep -i email`; check the provider's dashboard |
| Backup alert email | Backup failed | `journalctl -u maestro-backup -n 100`; the last line names which copy failed (`R2` or `second`). One company down only: the other still holds the backup; fix the settings or wait for the provider, and check the next hour's run |
| Documents alert email | The nightly copy of uploaded files failed or is short | `journalctl -u maestro-documents -n 100`. The files are still in R2; the next night retries, or run `sms copy-documents` |
| Files missing in Backblaze's **Browse Files** | Hidden, by mistake or by someone with the server's key | Turn on **Show hidden files**; a hidden file can be restored (**Unhide**) for 30 days. Treat an unexplained hide as a security incident: rotate the Backblaze key (§16) |
| Drill failed | The latest dump does not restore safely | `journalctl -u maestro-drill -n 100`. SEV-2: take a new backup, drill it, find out why |
| Disk above 80% | Images, logs or local dumps | `sms prune`; `du -sh /var/backups/maestro`; lower `BACKUP_RETENTION_DAYS`; resize the disk (§17) |
| A container restarts again and again | Out of memory or a crash | `docker stats --no-stream`; `sms logs <service>`; raise its memory limit or resize (§17) |
| Background jobs not running | Worker down | `sms logs worker`; operator console → Background jobs |
| Lost SSH access | Key lost | Provider's web console → log in → add a new key to `~maestro/.ssh/authorized_keys` |

For anything that affects schools, follow the incident runbook as well: decide
severity, tell people, and write the post-mortem afterwards.

## 16. Security

- **Who has access.** Only named people have keys in `authorized_keys`. Remove a
  key the day someone leaves. There is no shared login.
- **Root** cannot log in; passwords cannot be used; three failed key attempts end
  the connection; fail2ban blocks repeated attempts.
- **Updates.** Security updates install themselves daily; reboots are monthly
  (§11.3). Application updates are deploys (§12).
- **Rotating `AUTH_SECRET`** (if it may have leaked): put the current value in
  `AUTH_SECRET_PREVIOUS`, a new one in `AUTH_SECRET`, redeploy, and clear
  `AUTH_SECRET_PREVIOUS` after 30 days. Update the escrow. Everyone keeps their
  session during the overlap.
- **Rotating database, Redis, R2 and Backblaze credentials** is safe at any
  time: change them at the source (R2 dashboard; `b2 key create` as in §6.5,
  then delete the old key; `ALTER ROLE` for database roles), update the
  settings file, redeploy. Update the escrow.
- **`DATA_ENCRYPTION_KEY` is never rotated** on this platform; there is no
  in-place re-encryption. If it may have leaked, treat it as a security incident
  and read the backup runbook's section on the encryption key.
- **The database superuser** (`sms psql`) bypasses row-level security entirely.
  Use it to read, rarely; never to "quickly fix" a row a school can see.

## 17. Growing — and knowing when to stop

### 17.1 Resizing the server

Most providers resize in place in a few minutes (with a reboot). Afterwards,
raise Postgres's memory to match in the settings file, then redeploy the same tag:

| Server RAM | `PG_SHARED_BUFFERS` | `PG_EFFECTIVE_CACHE_SIZE` | `PG_MEMORY_LIMIT` | `API_MEMORY_LIMIT` |
|---|---|---|---|---|
| 8 GB | 1GB | 3GB | 3g | 1536m |
| 16 GB | 3GB | 8GB | 6g | 2g |
| 32 GB | 6GB | 18GB | 12g | 3g |

Take a backup before resizing (`sms backup`).

### 17.2 Signs you have outgrown one server

- CPU above 70% for most of the school day (`top`, or the provider's graphs).
- The database (`sms psql`, then `SELECT pg_size_pretty(pg_database_size('sms'));`)
  above half the disk.
- Pages slower than a second at peak, with the server busy.
- Schools whose contracts require an uptime figure a single server cannot honestly
  promise.

When two of these hold, plan the move: the **AWS migration** runbook.

## 18. Command reference

| Command | What it does |
|---|---|
| `sms env-check` | Validate the settings file |
| `sms deploy <tag>` | Back up, pull, start `<tag>`, wait until healthy |
| `sms rollback` | Deploy the previous version (asks for confirmation) |
| `sms status` | Version, health, tunnel, maintenance, backup and drill age, disk, memory |
| `sms logs [service]` | Follow logs: `backend`, `worker`, `frontend`, `nginx`, `cloudflared`, `postgres`, `redis` |
| `sms restart [service]` | Restart one service, or everything |
| `sms backup` | Back up now (local + encrypted off-site), verified |
| `sms copy-documents` | Copy uploaded files to Backblaze now, verified file by file |
| `sms backup --local-only --label X` | A local dump only, named with `X` |
| `sms drill [dump]` | Prove the newest (or a given) local dump restores safely |
| `sms maintenance on/off/status` | The maintenance page |
| `sms key-fingerprint` | The key's fingerprint, from the settings file and the database |
| `sms psql` | A database shell as superuser (read §16 first) |
| `sms prune` | Remove images no rollback can use |
| `sms compose …` | Any compose command, with the right files and version |

The files behind it, all in the repository:

| File | Purpose |
|---|---|
| `infrastructure/docker-compose.prod.yml` | The production settings layered on `docker-compose.yml` |
| `infrastructure/nginx/nginx.prod.conf` | nginx for production (tunnel, real IP, maintenance) |
| `infrastructure/.env.production.example` | The settings template |
| `infrastructure/server/sms` | The command above |
| `infrastructure/server/bootstrap.sh` | One-time server preparation |
| `infrastructure/server/backup-offsite.sh` | The backup job |
| `infrastructure/server/copy-documents.sh` | The nightly copy of uploaded files |
| `infrastructure/server/systemd/` | The backup, uploaded-files copy and drill timers |
| `infrastructure/scripts/backup.sh` | The single dump command everything uses |
| `infrastructure/scripts/restore-drill.sh` | The drill |
| `infrastructure/scripts/migration-verify.sh` | Proves two databases are identical (used for the AWS move) |
| `.github/workflows/images.yml` | Builds the images the server runs |
