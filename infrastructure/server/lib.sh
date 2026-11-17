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


# A healthchecks.io-style ping: <url> on success, <url>/fail on failure.
ping_hc() { [ -n "$1" ] && curl -fsS -m 10 --retry 3 "$1$2" >/dev/null 2>&1 || true; }
