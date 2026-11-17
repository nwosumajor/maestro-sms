#!/usr/bin/env bash
# =============================================================================
# backup-offsite.sh — dump the database, keep a local copy, ship an ENCRYPTED
# copy off the server, and SAY whether it worked.
# =============================================================================
# Runs every six hours from the maestro-backup timer, and before every deploy
# (`--local-only`, since a deploy may run a migration). On a single server the
# disk is a single point of failure: a dump that only exists on that disk is
# not a backup.
#
#   1. pg_dump inside the database container (version-matched — see backup.sh)
#      WITH grants, so a restore gives the app role back exactly what it had.
#   2. Keep it in $MAESTRO_BACKUP_DIR (BACKUP_RETENTION_DAYS of them) for the
#      weekly drill and for a fast local restore.
#   3. Encrypt to the age PUBLIC key (BACKUP_AGE_RECIPIENT). The private key is
#      NOT on this server: a stolen backup-bucket token reveals nothing, and the
#      dump holds children's records in the clear apart from the encrypted fields.
#   4. Upload to the BACKUP bucket with a token that can reach only that bucket,
#      then READ BACK its size: an upload that "succeeded" and stored nothing is
#      the failure a backup job must not be able to commit silently.
#   5. Also ship the settings file, encrypted the same way: with the database
#      dump it is everything needed to rebuild the server.
#   6. Ping HEALTHCHECK_BACKUP_URL (or <url>/fail). A backup nobody hears about
#      failing has, in practice, already failed.
#
#   backup-offsite.sh                 full run
#   backup-offsite.sh --local-only    dump locally only (pre-deploy)
#   backup-offsite.sh --label NAME    tag the file name (e.g. pre-deploy)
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

LOCAL_ONLY=0; LABEL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --local-only) LOCAL_ONLY=1 ;;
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
OUT="$(PG_CONTAINER="$PC" DATABASE_URL="postgresql://$U@localhost:5432/$DB" \
  "$INFRA/scripts/backup.sh" "$BACKUP_DIR" | tee /dev/stderr | sed -n 's/^\[backup\] wrote \(.*\) (.*$/\1/p' | tail -1)"
[ -n "$OUT" ] && [ -s "$OUT" ] || fail "the dump was not written"
if [ -n "$LABEL" ]; then NEW="${OUT%.dump}-$LABEL.dump"; mv "$OUT" "$NEW"; OUT="$NEW"; fi
chmod 600 "$OUT"
# A dump that pg_restore cannot even list is not a backup.
docker exec -i "$PC" pg_restore --list < "$OUT" > /dev/null || fail "pg_restore cannot read $OUT"
echo "[backup] local copy verified readable: $OUT"

if [ "$LOCAL_ONLY" = "1" ]; then trap - ERR; exit 0; fi

# 3-4. Encrypt and ship.
RECIPIENT="$(envget BACKUP_AGE_RECIPIENT)"; BUCKET="$(envget BACKUP_BUCKET)"; ENDPOINT="$(envget S3_ENDPOINT)"
KEY_ID="$(envget BACKUP_ACCESS_KEY_ID)"; SECRET="$(envget BACKUP_SECRET_ACCESS_KEY)"
[ -n "$RECIPIENT" ] && [ -n "$BUCKET" ] && [ -n "$KEY_ID" ] && [ -n "$SECRET" ] || fail "off-site settings are incomplete (BACKUP_* in $ENV_FILE)"
command -v age >/dev/null || fail "age is not installed (apt install age)"

STAGE="$(mktemp -d)"; trap 'rm -rf "$STAGE"' EXIT
NAME="$(basename "$OUT").age"
age -r "$RECIPIENT" -o "$STAGE/$NAME" "$OUT"
cp "$ENV_FILE" "$STAGE/env"; ENVNAME="env-$(date -u +%Y%m%dT%H%M%SZ).age"
age -r "$RECIPIENT" -o "$STAGE/$ENVNAME" "$STAGE/env"; rm -f "$STAGE/env"

s3() {
  # AWS_CLI_NETWORK: only for a rehearsal whose stand-in bucket lives on a
  # compose network. On a server the endpoint is R2, on the public internet.
  docker run --rm -v "$STAGE:/data:ro" ${AWS_CLI_NETWORK:+--network "$AWS_CLI_NETWORK"} \
    -e AWS_ACCESS_KEY_ID="$KEY_ID" -e AWS_SECRET_ACCESS_KEY="$SECRET" -e AWS_DEFAULT_REGION=auto \
    "$AWS_CLI_IMAGE" --endpoint-url "$ENDPOINT" "$@"
}
PREFIX="postgres/$(date -u +%Y/%m)"
s3 s3 cp "/data/$NAME" "s3://$BUCKET/$PREFIX/$NAME" --only-show-errors
s3 s3 cp "/data/$ENVNAME" "s3://$BUCKET/config/$ENVNAME" --only-show-errors

LOCAL_SIZE="$(stat -c %s "$STAGE/$NAME")"
REMOTE_SIZE="$(s3 s3api head-object --bucket "$BUCKET" --key "$PREFIX/$NAME" --query ContentLength --output text | tr -dc 0-9)"
[ "$LOCAL_SIZE" = "$REMOTE_SIZE" ] || fail "uploaded size $REMOTE_SIZE does not match local $LOCAL_SIZE"

trap - ERR
echo "$(date -u +%FT%TZ) $PREFIX/$NAME ($LOCAL_SIZE bytes)" > "$STATE/last-offsite"
ping_hc "$HC_URL" ""
grn "[backup] off-site copy verified: s3://$BUCKET/$PREFIX/$NAME ($LOCAL_SIZE bytes)"
