# shellcheck shell=bash
# =============================================================================
# Shared by `sms` and `backup-offsite.sh`: ONE reading of the settings file and
# ONE way of finding the database container, so the two cannot disagree.
# Expects ROOT, INFRA, ENV_FILE, STATE, PROJECT and DRY_RUN to be set.
# =============================================================================
red()  { printf '\033[31m%s\033[0m\n' "$*" >&2; }
grn()  { printf '\033[32m%s\033[0m\n' "$*"; }
yel()  { printf '\033[33m%s\033[0m\n' "$*"; }
die()  { red "sms: $*"; exit 1; }
run()  { if [ "$DRY_RUN" = "1" ]; then echo "+ $*"; else "$@"; fi; }

# --- the settings file -------------------------------------------------------
# Read KEY=VALUE without SOURCING it: a value such as
# `EMAIL_FROM=MAESTRO-SMS <no-reply@…>` is a redirection to the shell. Compose
# parses the file itself; this only needs to look values up.
envget() {
  [ -f "$ENV_FILE" ] || return 0
  awk -v k="$1" '
    /^[[:space:]]*#/ { next }
    { i = index($0, "="); if (i == 0) next
      key = substr($0, 1, i - 1); gsub(/^[[:space:]]+|[[:space:]]+$/, "", key)
      if (key != k) next
      v = substr($0, i + 1); sub(/[[:space:]]+#.*$/, "", v); gsub(/^[[:space:]]+|[[:space:]]+$/, "", v)
      if (v ~ /^".*"$/ || v ~ /^\x27.*\x27$/) v = substr(v, 2, length(v) - 2)
      val = v }
    END { if (val != "") print val }' "$ENV_FILE"
}

current_tag()  { cat "$STATE/current-tag" 2>/dev/null || true; }
previous_tag() { cat "$STATE/previous-tag" 2>/dev/null || true; }
registry()     { local r; r="$(envget IMAGE_REGISTRY)"; echo "${r:-ghcr.io/nwosumajor}"; }

# Every compose call, in ONE place: both files, the project name, the env file
# and the image tag. `tag` defaults to what is running.
compose() {
  local tag="${COMPOSE_TAG:-$(current_tag)}"
  [ -n "$tag" ] || die "no image tag recorded yet — run: sms deploy <tag>"
  API_IMAGE="$(registry)/maestro-sms-api:$tag" \
  WEB_IMAGE="$(registry)/maestro-sms-web:$tag" \
  IMAGE_TAG="$tag" \
  run docker compose --project-name "$PROJECT" --env-file "$ENV_FILE" \
    -f "$INFRA/docker-compose.yml" -f "$INFRA/docker-compose.prod.yml" "$@"
}

pg_container() { docker ps -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=postgres" | head -1; }


# Which LONG-TERM copies does a keeper taken at epoch $1 owe? One prefix per
# line: `monthly/YYYY/MM` for the first keeper of each month, `yearly/YYYY` for
# the first of each year. The 90-day keepers alone leave a gap a school feels:
# a mistake nobody notices for a term — a wiped fee ledger, an import that
# overwrote pupils' records — has outlived every backup that could undo it.
# "Due" is read from what was last RECORDED, and that is written only once
# every target has the copy (longterm_record), so a failed copy stays due.
longterm_due() {
  local m y
  m="$(date -u -d "@$1" +%Y/%m)"; y="$(date -u -d "@$1" +%Y)"
  [ "$(cat "$STATE/last-monthly" 2>/dev/null || true)" = "$m" ] || echo "monthly/$m"
  [ "$(cat "$STATE/last-yearly" 2>/dev/null || true)" = "$y" ] || echo "yearly/$y"
}
longterm_record() {
  date -u -d "@$1" +%Y/%m > "$STATE/last-monthly"
  date -u -d "@$1" +%Y > "$STATE/last-yearly"
}

# The SECOND COPY's settings, read ONE way by the backup, the documents copy
# and `sms env-check`. There were three copies of this rule and they disagreed:
# env-check counted four non-empty values and passed an endpoint written
# without https://, from which the backup could not read the region — so the
# first real backup failed where the settings check should have.
# Backblaze's endpoint names its region (https://s3.<region>.backblazeb2.com)
# and requests are signed with it, so it is read from there unless stated.
backup2_region() {
  local r; r="$(envget BACKUP2_REGION)"
  [ -n "$r" ] || r="$(envget BACKUP2_ENDPOINT | sed -n 's#^https://s3\.\([a-z0-9-]*\)\.backblazeb2\.com/*$#\1#p')"
  printf '%s' "$r"
}
backup2_set() { [ -n "$(envget BACKUP2_BUCKET)$(envget BACKUP2_ENDPOINT)$(envget BACKUP2_ACCESS_KEY_ID)$(envget BACKUP2_SECRET_ACCESS_KEY)" ]; }
# Prints NOTHING when the second copy is unset or usable; otherwise ONE line
# naming what to fix. The endpoint is not a secret and is quoted back; the keys
# never are.
# The nightly copy of uploaded files is ENCRYPTED with this passphrase (rclone
# crypt) before it reaches the second company, so that company — and anybody
# who can compel it — holds birth certificates it cannot read. Prints NOTHING
# when there is no second copy or the passphrase is usable; otherwise ONE line.
# The value is never printed. It is recoverable from the age-encrypted settings
# file every keeper backup ships, so the escrowed age key is enough to read the
# copy back.
documents_copy_problem() {
  backup2_set || return 0
  local p; p="$(envget DOCUMENTS_COPY_PASSPHRASE)"
  if [ -z "$p" ]; then
    echo "DOCUMENTS_COPY_PASSPHRASE is empty — the nightly copy of uploaded files is refused rather than sent unencrypted. Add one on the server: echo \"DOCUMENTS_COPY_PASSPHRASE=\$(openssl rand -hex 32)\" >> .env (runbook §6.6)"
    return 0
  fi
  [ "${#p}" -ge 32 ] || echo "DOCUMENTS_COPY_PASSPHRASE is shorter than 32 characters — generate one with: openssl rand -hex 32"
}

backup2_problem() {
  local k n=0 e
  for k in BACKUP2_BUCKET BACKUP2_ENDPOINT BACKUP2_ACCESS_KEY_ID BACKUP2_SECRET_ACCESS_KEY; do
    [ -n "$(envget "$k")" ] && n=$((n + 1))
  done
  [ "$n" = 0 ] && return 0
  if [ "$n" -lt 4 ]; then
    echo "the second backup copy is half-configured: set all of BACKUP2_BUCKET, BACKUP2_ENDPOINT, BACKUP2_ACCESS_KEY_ID, BACKUP2_SECRET_ACCESS_KEY"
    return 0
  fi
  e="$(envget BACKUP2_ENDPOINT)"
  case "$e" in
    https://*) ;;
    *) echo "BACKUP2_ENDPOINT must start with https:// (got '$e') — e.g. https://s3.us-east-005.backblazeb2.com"; return 0 ;;
  esac
  [ -n "$(backup2_region)" ] \
    || echo "BACKUP2_ENDPOINT names no region (got '$e', expected https://s3.<region>.backblazeb2.com) — correct it, or set BACKUP2_REGION"
}

# A healthchecks.io-style ping: <url> on success, <url>/fail on failure.
ping_hc() { [ -n "$1" ] && curl -fsS -m 10 --retry 3 "$1$2" >/dev/null 2>&1 || true; }
