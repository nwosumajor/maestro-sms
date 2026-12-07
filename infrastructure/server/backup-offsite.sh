#!/usr/bin/env bash
# =============================================================================
# backup-offsite.sh — dump the database, keep a local copy, ship an ENCRYPTED
# copy off the server, and SAY whether it worked.
# =============================================================================
# Runs EVERY HOUR from the maestro-backup timer, and before every deploy
# (`--local-only`, since a deploy may run a migration). On a single server the
# disk is a single point of failure: a dump that only exists on that disk is
# not a backup — and neither is one that exists only with one company.
#
#   1. pg_dump inside the database container (version-matched — see backup.sh)
#      WITH grants, so a restore gives the app role back exactly what it had.
#   2. Keep it in $MAESTRO_BACKUP_DIR (BACKUP_RETENTION_DAYS of them) for the
#      weekly drill and for a fast local restore.
#   3. Encrypt to the age PUBLIC key (BACKUP_AGE_RECIPIENT). The private key is
#      NOT on this server: a stolen backup-bucket token reveals nothing, and the
#      dump holds children's records in the clear apart from the encrypted fields.
#   4. Upload to R2 AND to a second company (Backblaze B2), each with a token
#      that reaches only its bucket, then READ BACK each size: an upload that
#      "succeeded" and stored nothing is the failure a backup job must not be
#      able to commit silently.
#   5. Every sixth hour is a KEEPER (90 days); the rest are HOURLY (7 days).
#      A keeper also ships the settings file, encrypted the same way: with the
#      database dump it is everything needed to rebuild the server. The first
#      keeper of each month is ALSO stored under monthly/ (kept 2 years) and the
#      first of each year under yearly/ (kept 7 years) — the bucket's lifecycle
#      rules decide how long, this script only decides which copies are owed.
#   6. Ping HEALTHCHECK_BACKUP_URL (or <url>/fail). A backup nobody hears about
#      failing has, in practice, already failed.
#
#   backup-offsite.sh                 full run
#   backup-offsite.sh --local-only    dump locally only (pre-deploy)
#   backup-offsite.sh --label NAME    tag the file name (e.g. pre-deploy)
#   backup-offsite.sh --keeper        make THIS run a 90-day keeper whatever the
#                                     hour (a backup somebody means to keep —
#                                     before a restore, the AWS cutover)
# =============================================================================
set -Eeuo pipefail

ROOT="${MAESTRO_ROOT:-/opt/maestro}"
INFRA="$ROOT/infrastructure"
ENV_FILE="${MAESTRO_ENV_FILE:-$INFRA/.env}"
STATE="${MAESTRO_STATE_DIR:-/var/lib/maestro}"
BACKUP_DIR="${MAESTRO_BACKUP_DIR:-/var/backups/maestro}"
PROJECT="${MAESTRO_PROJECT:-sms}"
DRY_RUN="${DRY_RUN:-0}"
AWS_CLI_IMAGE="${AWS_CLI_IMAGE:-amazon/aws-cli:2.17.0}"
# shellcheck source=lib.sh
. "$(dirname "$(readlink -f "$0")")/lib.sh"

LOCAL_ONLY=0; LABEL=""; FORCE_KEEPER=0
while [ $# -gt 0 ]; do
  case "$1" in
    --local-only) LOCAL_ONLY=1 ;;
    --keeper) FORCE_KEEPER=1 ;;
    --label) LABEL="$2"; shift ;;
    *) die "unknown option $1" ;;
  esac
  shift
done

HC_URL="$(envget HEALTHCHECK_BACKUP_URL)"
fail() { red "backup: $*"; [ "$LOCAL_ONLY" = "1" ] || ping_hc "$HC_URL" "/fail"; exit 1; }
# `set -E` (errtrace, above) is what makes this trap fire for a command that
# fails INSIDE a function — without it a failed upload (in `s3`) exited silently
# and the failure alert was never sent: the one outcome a backup job must not have.
trap 'fail "aborted at line $LINENO"' ERR

PC="$(pg_container)"; [ -n "$PC" ] || fail "the postgres container is not running"
U="$(envget POSTGRES_USER)"; U="${U:-postgres}"
DB="$(envget POSTGRES_DB)"; DB="${DB:-sms}"
mkdir -p "$BACKUP_DIR" "$STATE"; chmod 700 "$BACKUP_DIR"

# 1-2. Dump locally, through the ONE dump script (so its flags cannot drift).
BACKUP_RETENTION_DAYS="$(envget BACKUP_RETENTION_DAYS)"; export BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-7}"
# The dump's own output goes to a log file, is shown, and is then read for the
# file name. NEVER `tee /dev/stderr`: under systemd stderr is the journal's
# SOCKET, which cannot be opened by path (ENXIO), so every TIMER run died here
# while every run typed at a terminal passed. Nor inside `$( … )`: the ERR trap
# fires once in the subshell and again in the script — two failure pings.
DUMP_LOG="$BACKUP_DIR/.last-dump.log"
PG_CONTAINER="$PC" DATABASE_URL="postgresql://$U@localhost:5432/$DB" \
  "$INFRA/scripts/backup.sh" "$BACKUP_DIR" > "$DUMP_LOG" 2>&1 \
  || { cat "$DUMP_LOG" >&2; fail "the dump failed (output above)"; }
cat "$DUMP_LOG"
OUT="$(sed -n 's/^\[backup\] wrote \(.*\) (.*$/\1/p' "$DUMP_LOG" | tail -1)"
[ -n "$OUT" ] && [ -s "$OUT" ] || fail "the dump was not written"
if [ -n "$LABEL" ]; then NEW="${OUT%.dump}-$LABEL.dump"; mv "$OUT" "$NEW"; OUT="$NEW"; fi
chmod 600 "$OUT"
# A dump that pg_restore cannot even list is not a backup.
docker exec -i "$PC" pg_restore --list < "$OUT" > /dev/null || fail "pg_restore cannot read $OUT"
echo "[backup] local copy verified readable: $OUT"

if [ "$LOCAL_ONLY" = "1" ]; then trap - ERR; exit 0; fi

# 3. Which TIER is this run? Hourly runs keep the worst-case loss to an hour;
# every sixth hour (measured from the last one, not the clock, so a run missed
# while the server was off is made up by the next) is a KEEPER, kept 90 days
# off-site with the settings file beside it. Hourly copies are kept 7 days
# off-site and BACKUP_HOURLY_LOCAL_HOURS on this disk — keeping 90 days of
# hourly dumps would cost six times as much to say nothing more useful.
NOW="$(date +%s)"; LAST_KEEPER="$(cat "$STATE/last-keeper" 2>/dev/null | tr -dc 0-9 || true)"
if [ "$FORCE_KEEPER" = 1 ] || [ -z "$LAST_KEEPER" ] || [ $(( NOW - LAST_KEEPER )) -ge 19800 ]; then
  TIER=keeper; PREFIX="postgres/$(date -u +%Y/%m)"
else
  TIER=hourly; PREFIX="hourly/$(date -u +%Y/%m/%d)"
  NEW="${OUT%.dump}-hourly.dump"; mv "$OUT" "$NEW"; OUT="$NEW"
  HOURS="$(envget BACKUP_HOURLY_LOCAL_HOURS)"; HOURS="${HOURS:-48}"
  find "$BACKUP_DIR" -name 'sms-*-hourly.dump' -type f -mmin "+$(( HOURS * 60 ))" -print -delete | sed 's/^/[backup] pruned /' || true
fi
echo "[backup] tier: $TIER"
# Every key this run's dump is stored under, at EVERY target.
LONGTERM=()
[ "$TIER" = keeper ] && mapfile -t LONGTERM < <(longterm_due "$NOW")
[ "${#LONGTERM[@]}" -gt 0 ] && echo "[backup] also owed: ${LONGTERM[*]}"

# 4. Encrypt once.
RECIPIENT="$(envget BACKUP_AGE_RECIPIENT)"
[ -n "$RECIPIENT" ] || fail "BACKUP_AGE_RECIPIENT is empty in $ENV_FILE"
command -v age >/dev/null || fail "age is not installed (apt install age)"
STAGE="$(mktemp -d)"; trap 'rm -rf "$STAGE"' EXIT
NAME="$(basename "$OUT").age"
age -r "$RECIPIENT" -o "$STAGE/$NAME" "$OUT"
ENVNAME=""
if [ "$TIER" = keeper ]; then
  cp "$ENV_FILE" "$STAGE/env"; ENVNAME="env-$(date -u +%Y%m%dT%H%M%SZ).age"
  age -r "$RECIPIENT" -o "$STAGE/$ENVNAME" "$STAGE/env"; rm -f "$STAGE/env"
fi
LOCAL_SIZE="$(stat -c %s "$STAGE/$NAME")"
KEYS=("$PREFIX/$NAME")
for p in "${LONGTERM[@]}"; do KEYS+=("$p/$NAME"); done

# 5. Ship to EVERY off-site target, and verify each by reading its size back.
#   R2        (BACKUP_*)   — required.
#   SECOND    (BACKUP2_*)  — a different COMPANY (Backblaze B2), so that losing
#                            the Cloudflare account — suspended, taken over,
#                            billing lapsed — does not take every backup with
#                            it. Its key can write but NOT delete (runbook §6.5),
#                            so neither can anybody who breaks into this server.
# A target that fails does not stop the other: one good copy is worth having,
# and the run still reports FAILURE so somebody is told.
#
# No `set -e` inside `ship`: a function called from `if` runs with errexit OFF,
# so every step checks itself and returns non-zero.
ship() { # label endpoint region bucket key-id secret
  local label="$1" endpoint="$2" region="$3" bucket="$4" kid="$5" sec="$6" remote
  s3() {
    # AWS_CLI_NETWORK: only for a rehearsal whose stand-in bucket lives on a
    # compose network. On a server the endpoints are on the public internet.
    # The keys go to the container BY NAME (`-e NAME`, value from this
    # environment): a value on the command line is readable in the process list.
    AWS_ACCESS_KEY_ID="$kid" AWS_SECRET_ACCESS_KEY="$sec" AWS_DEFAULT_REGION="$region" \
    docker run --rm -v "$STAGE:/data:ro" ${AWS_CLI_NETWORK:+--network "$AWS_CLI_NETWORK"} \
      -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_DEFAULT_REGION \
      "$AWS_CLI_IMAGE" --endpoint-url "$endpoint" "$@"
  }
  if [ -n "$ENVNAME" ]; then
    s3 s3 cp "/data/$ENVNAME" "s3://$bucket/config/$ENVNAME" --only-show-errors || { red "[backup] $label: settings upload failed"; return 1; }
  fi
  local key
  for key in "${KEYS[@]}"; do
    s3 s3 cp "/data/$NAME" "s3://$bucket/$key" --only-show-errors || { red "[backup] $label: upload of $key failed"; return 1; }
    remote="$(s3 s3api head-object --bucket "$bucket" --key "$key" --query ContentLength --output text | tr -dc 0-9)"
    [ "$LOCAL_SIZE" = "$remote" ] || { red "[backup] $label: $key stored size '${remote:-none}' does not match local $LOCAL_SIZE"; return 1; }
    grn "[backup] $label copy verified: s3://$bucket/$key ($LOCAL_SIZE bytes)"
  done
}

trap - ERR   # from here every failure is collected and reported together
FAILED=()

BUCKET="$(envget BACKUP_BUCKET)"; ENDPOINT="$(envget S3_ENDPOINT)"
KEY_ID="$(envget BACKUP_ACCESS_KEY_ID)"; SECRET="$(envget BACKUP_SECRET_ACCESS_KEY)"
if [ -n "$BUCKET" ] && [ -n "$ENDPOINT" ] && [ -n "$KEY_ID" ] && [ -n "$SECRET" ]; then
  if ship R2 "$ENDPOINT" auto "$BUCKET" "$KEY_ID" "$SECRET"; then
    echo "$(date -u +%FT%TZ) $PREFIX/$NAME ($LOCAL_SIZE bytes)" > "$STATE/last-offsite"
  else FAILED+=(R2); fi
else
  red "[backup] R2 settings are incomplete (BACKUP_BUCKET, S3_ENDPOINT, BACKUP_ACCESS_KEY_ID, BACKUP_SECRET_ACCESS_KEY)"; FAILED+=(R2)
fi

B2_BUCKET="$(envget BACKUP2_BUCKET)"; B2_ENDPOINT="$(envget BACKUP2_ENDPOINT)"; B2_REGION="$(backup2_region)"
B2_KEY_ID="$(envget BACKUP2_ACCESS_KEY_ID)"; B2_SECRET="$(envget BACKUP2_SECRET_ACCESS_KEY)"
B2_PROBLEM="$(backup2_problem)"   # the SAME rule `sms env-check` applies (lib.sh)
if ! backup2_set; then
  yel "[backup] no second copy: BACKUP2_* is not set (runbook §6.5). Losing the Cloudflare account would lose every backup."
elif [ -z "$B2_PROBLEM" ]; then
  if ship second "$B2_ENDPOINT" "$B2_REGION" "$B2_BUCKET" "$B2_KEY_ID" "$B2_SECRET"; then
    echo "$(date -u +%FT%TZ) $PREFIX/$NAME ($LOCAL_SIZE bytes)" > "$STATE/last-offsite-second"
  else FAILED+=(second); fi
else
  red "[backup] $B2_PROBLEM"
  FAILED+=(second)
fi

if [ "${#FAILED[@]}" -gt 0 ]; then
  # A keeper that did not reach every target stays DUE, so the next hour retries
  # it rather than waiting six.
  fail "off-site copy FAILED for: ${FAILED[*]}"
fi
if [ "$TIER" = keeper ]; then
  echo "$NOW" > "$STATE/last-keeper"
  longterm_record "$NOW"
fi
ping_hc "$HC_URL" ""
grn "[backup] $TIER backup complete"
