#!/usr/bin/env bash
# =============================================================================
# copy-documents.sh — a second copy of every UPLOADED FILE, at a second company
# =============================================================================
# Runs NIGHTLY from the maestro-documents timer. The database is backed up to
# two companies every hour; the files people upload (birth certificates,
# assignments, CVs, lesson recordings) lived in ONE bucket at ONE company, so
# losing the Cloudflare account — suspended, taken over, billing lapsed, a
# bucket deleted by mistake — lost every one of them while the database that
# names them came back from Backblaze intact. Report cards can be regenerated
# from the marks; an uploaded file cannot be regenerated from anything.
#
#   1. Copy every object in DOCUMENTS_BUCKET (R2) to BACKUP2_BUCKET under
#      documents-encrypted/ (Backblaze), ENCRYPTED on the way by rclone crypt
#      with DOCUMENTS_COPY_PASSPHRASE (contents AND file names), so the second
#      company holds children's documents it cannot read, with the SAME key the backups use. That key can
#      add files and cannot delete one, so neither can anybody who breaks into
#      this server. `rclone copy`, never `sync`: nothing is ever removed from
#      the copy. (Consequence: a file the school ERASES stays in the copy —
#      runbook §6.6 says what that means and how it is handled.)
#   2. Verify: every file in R2 must be in the copy at the same size
#      (`rclone check --one-way`). A copy that "succeeded" and is short is the
#      failure this job must not be able to commit silently.
#   3. Ping HEALTHCHECK_DOCUMENTS_URL (or <url>/fail).
#
# Sizes, not checksums, decide what is copied and what is checked: comparing
# checksums or modification times costs one request per file per night, and
# Backblaze charges for those past a daily allowance. A stored file's key is
# unique to it, so a same-size replacement under the same key does not happen.
# =============================================================================
set -Eeuo pipefail

ROOT="${MAESTRO_ROOT:-/opt/maestro}"
INFRA="$ROOT/infrastructure"
ENV_FILE="${MAESTRO_ENV_FILE:-$INFRA/.env}"
STATE="${MAESTRO_STATE_DIR:-/var/lib/maestro}"
PROJECT="${MAESTRO_PROJECT:-sms}"
DRY_RUN="${DRY_RUN:-0}"
RCLONE_IMAGE="${RCLONE_IMAGE:-rclone/rclone:1.68.2}"
# shellcheck source=lib.sh
. "$(dirname "$(readlink -f "$0")")/lib.sh"

HC_URL="$(envget HEALTHCHECK_DOCUMENTS_URL)"
fail() { red "documents: $*"; [ "$DRY_RUN" = "1" ] || ping_hc "$HC_URL" "/fail"; exit 1; }
trap 'fail "aborted at line $LINENO"' ERR

DOCS="$(envget DOCUMENTS_BUCKET)"; ENDPOINT="$(envget S3_ENDPOINT)"
KEY_ID="$(envget STORAGE_ACCESS_KEY_ID)"; SECRET="$(envget STORAGE_SECRET_ACCESS_KEY)"
B2_BUCKET="$(envget BACKUP2_BUCKET)"; B2_ENDPOINT="$(envget BACKUP2_ENDPOINT)"; B2_REGION="$(backup2_region)"
B2_KEY_ID="$(envget BACKUP2_ACCESS_KEY_ID)"; B2_SECRET="$(envget BACKUP2_SECRET_ACCESS_KEY)"

[ -n "$DOCS" ] && [ -n "$ENDPOINT" ] && [ -n "$KEY_ID" ] && [ -n "$SECRET" ] \
  || fail "the documents bucket settings are incomplete (DOCUMENTS_BUCKET, S3_ENDPOINT, STORAGE_ACCESS_KEY_ID, STORAGE_SECRET_ACCESS_KEY)"
if ! backup2_set; then
  # Not configured is not the same as broken — but it is NOT a success either:
  # no ping, so a healthcheck that expects one says the copy is not happening.
  yel "[documents] no second copy: BACKUP2_* is not set (runbook §6.5). Losing the Cloudflare account would lose every uploaded file."
  trap - ERR; exit 0
fi
B2_PROBLEM="$(backup2_problem)"   # the SAME rule `sms env-check` applies (lib.sh)
[ -z "$B2_PROBLEM" ] || fail "$B2_PROBLEM"
DOC_PROBLEM="$(documents_copy_problem)"   # likewise: never send them unencrypted
[ -z "$DOC_PROBLEM" ] || fail "$DOC_PROBLEM"

# rclone wants the passphrase OBSCURED. It goes in on stdin, never on a command
# line, and the container has no network.
if [ "$DRY_RUN" = "1" ]; then OBSCURED="dry-run-obscured"
else
  OBSCURED="$(envget DOCUMENTS_COPY_PASSPHRASE | docker run --rm -i --network none "$RCLONE_IMAGE" obscure -)" \
    || fail "could not prepare the encryption passphrase"
  [ -n "$OBSCURED" ] || fail "could not prepare the encryption passphrase"
fi

# Both remotes are defined in the ENVIRONMENT, never in a config file on disk,
# and handed to the container BY NAME (`-e NAME`, no value): a value on the
# command line is readable in the process list and is printed by DRY_RUN.
# `no_check_bucket`: neither key may create a bucket, and rclone would try.
export RCLONE_CONFIG_SRC_TYPE=s3 RCLONE_CONFIG_SRC_PROVIDER=Cloudflare RCLONE_CONFIG_SRC_REGION=auto \
  RCLONE_CONFIG_SRC_ENDPOINT="$ENDPOINT" RCLONE_CONFIG_SRC_ACCESS_KEY_ID="$KEY_ID" \
  RCLONE_CONFIG_SRC_SECRET_ACCESS_KEY="$SECRET" RCLONE_CONFIG_SRC_NO_CHECK_BUCKET=true \
  RCLONE_CONFIG_DST_TYPE=s3 RCLONE_CONFIG_DST_PROVIDER=Other RCLONE_CONFIG_DST_REGION="$B2_REGION" \
  RCLONE_CONFIG_DST_ENDPOINT="$B2_ENDPOINT" RCLONE_CONFIG_DST_ACCESS_KEY_ID="$B2_KEY_ID" \
  RCLONE_CONFIG_DST_SECRET_ACCESS_KEY="$B2_SECRET" RCLONE_CONFIG_DST_NO_CHECK_BUCKET=true \
  RCLONE_CONFIG_ENC_TYPE=crypt RCLONE_CONFIG_ENC_REMOTE="dst:$B2_BUCKET/documents-encrypted" \
  RCLONE_CONFIG_ENC_PASSWORD="$OBSCURED" RCLONE_CONFIG_ENC_FILENAME_ENCRYPTION=standard \
  RCLONE_CONFIG_ENC_DIRECTORY_NAME_ENCRYPTION=true
RCLONE_ENV=()
for v in $(compgen -e | grep '^RCLONE_CONFIG_'); do RCLONE_ENV+=(-e "$v"); done
rclone() { run docker run --rm ${AWS_CLI_NETWORK:+--network "$AWS_CLI_NETWORK"} "${RCLONE_ENV[@]}" "$RCLONE_IMAGE" "$@"; }

# `enc:` is the crypt layer over dst:<bucket>/documents-encrypted. Sizes it
# reports are the DECRYPTED sizes, so the size-only check below still compares
# like with like. (The old plain documents/ prefix is no longer written.)
SRC="src:$DOCS"; DST="enc:"
echo "[documents] copying $DOCS -> $B2_BUCKET/documents-encrypted/ (encrypted)"
rclone copy "$SRC" "$DST" --size-only --transfers 8 --stats-one-line --stats 0 -v 2>&1 | tail -5 \
  || fail "the copy failed"
echo "[documents] checking every file arrived"
rclone check "$SRC" "$DST" --one-way --size-only 2>&1 | tail -3 \
  || fail "the copy is INCOMPLETE: some files in $DOCS are missing or a different size in the copy"

trap - ERR
[ "$DRY_RUN" = "1" ] || { mkdir -p "$STATE"; echo "$(date -u +%FT%TZ) $DOCS -> $B2_BUCKET/documents-encrypted/ (encrypted, verified)" > "$STATE/last-documents-copy"; }
ping_hc "$HC_URL" ""
grn "[documents] copy complete and verified"
