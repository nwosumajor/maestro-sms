#!/usr/bin/env bash
# =============================================================================
# migration-verify.sh — prove a moved database is the SAME database
# =============================================================================
# Compares a SOURCE database (the old server) with a TARGET (the new one — RDS
# after a move to AWS, or a scratch copy) and fails on any difference in what
# the application depends on. "The restore had no errors" is not the same claim:
# a restore can finish cleanly with grants missing, a migration unrecorded, or a
# table short of rows, and each of those is an outage that starts later.
#
# Compared, exactly (no sampling, no tolerances):
#   1. every table's ROW COUNT                — nothing lost or doubled
#   2. the applied Prisma migrations          — the history replays identically
#   3. row-level security on/off per table    — isolation came across
#   4. every POLICY and its expression         — isolation means the same thing
#   5. the app role's table, column and function GRANTS — the app can still read
#   6. functions and triggers                  — the ledger's guards came across
#   7. the encryption-key FINGERPRINT          — the same key opens both
#
# Run it with WRITES STOPPED on the source (maintenance mode), or the row
# counts of busy tables legitimately differ.
#
# Each side is reached EITHER through a database container on this machine
# (*_CONTAINER, e.g. the single server's postgres) OR by URL through a
# version-matched client container (*_URL — e.g. RDS through the SSM tunnel on
# localhost:15432). Superuser/master credentials: the app role cannot see every
# row under RLS.
#
#   SOURCE_CONTAINER=sms-postgres-1 SOURCE_DB=sms \
#   TARGET_URL=postgresql://sms_migrator:…@localhost:15432/sms \
#   ./migration-verify.sh
#
# Exit 0 = identical in every respect above. Exit 1 = a difference, printed.
# =============================================================================
set -euo pipefail

APP_ROLE="${APP_DB_USERNAME:-major_user}"
CLIENT_IMAGE="${PG_CLIENT_IMAGE:-postgres:16-alpine}"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
FAILS=0

q() { # q <side> <sql>
  local side="$1" sql="$2" container url db user
  if [ "$side" = source ]; then container="${SOURCE_CONTAINER:-}"; url="${SOURCE_URL:-}"; db="${SOURCE_DB:-sms}"; user="${SOURCE_USER:-postgres}"
  else container="${TARGET_CONTAINER:-}"; url="${TARGET_URL:-}"; db="${TARGET_DB:-sms}"; user="${TARGET_USER:-postgres}"; fi
  if [ -n "$container" ]; then
    docker exec -i "$container" psql -X -q -v ON_ERROR_STOP=1 -U "$user" -d "$db" -tA -F '|' -c "$sql"
  elif [ -n "$url" ]; then
    docker run --rm -i --network host "$CLIENT_IMAGE" psql -X -q -v ON_ERROR_STOP=1 "$url" -tA -F '|' -c "$sql"
  else
    echo "migration-verify: set ${side^^}_CONTAINER or ${side^^}_URL" >&2; exit 2
  fi
}

compare() { # compare <name> <sql>
  local name="$1" sql="$2"
  q source "$sql" | LC_ALL=C sort > "$WORK/s" || { echo "FAIL  $name — could not query the SOURCE"; FAILS=$((FAILS+1)); return; }
  q target "$sql" | LC_ALL=C sort > "$WORK/t" || { echo "FAIL  $name — could not query the TARGET"; FAILS=$((FAILS+1)); return; }
  local n; n="$(wc -l < "$WORK/s" | tr -d ' ')"
  if [ "$n" = "0" ]; then
    # A check that compared nothing must not read as a pass.
    echo "FAIL  $name — the SOURCE returned nothing to compare"; FAILS=$((FAILS+1)); return
  fi
  if diff -q "$WORK/s" "$WORK/t" > /dev/null; then
    echo "PASS  $name ($n identical)"
  else
    echo "FAIL  $name — differences (< source, > target):"
    { diff "$WORK/s" "$WORK/t" || true; } | grep '^[<>]' | head -20 | sed 's/^/        /' || true
    FAILS=$((FAILS+1))
  fi
}

echo "Comparing source and target…"

# 1. Exact row counts, every base table (a partitioned parent counts its
#    partitions; the partitions themselves are skipped so nothing is counted twice).
TABLES_SQL="SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname='public' AND c.relkind IN ('r','p') AND NOT c.relispartition ORDER BY 1"
q source "$TABLES_SQL" > "$WORK/tables"
COUNT_SQL="$(awk 'BEGIN{ORS=""} {gsub(/"/,"\"\"",$0); if (NR>1) print " UNION ALL "; printf "SELECT %c%s%c, count(*) FROM \"%s\"", 39, $0, 39, $0}' "$WORK/tables")"
[ -n "$COUNT_SQL" ] || { echo "FAIL  the source has no tables"; exit 1; }
compare "row counts per table" "$COUNT_SQL"

# 2. Migration history.
compare "applied migrations" \
  "SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL"

# 3-4. Row-level security and every policy's meaning.
compare "row-level security per table" \
  "SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relkind IN ('r','p')"
compare "policies" \
  "SELECT tablename, policyname, cmd, permissive, roles::text, md5(coalesce(qual,'')), md5(coalesce(with_check,'')) FROM pg_policies WHERE schemaname='public'"

# 5. The app role's grants: tables, columns and functions.
compare "table grants to $APP_ROLE" \
  "SELECT table_name, privilege_type FROM information_schema.role_table_grants WHERE grantee='$APP_ROLE'"
compare "column grants to $APP_ROLE" \
  "SELECT table_name, column_name, privilege_type FROM information_schema.column_privileges WHERE grantee='$APP_ROLE'"
compare "function grants to $APP_ROLE" \
  "SELECT routine_name, privilege_type FROM information_schema.routine_privileges WHERE grantee='$APP_ROLE'"

# 6. Functions (incl. SECURITY DEFINER flag) and triggers.
compare "functions" \
  "SELECT p.proname, p.prosecdef, md5(p.prosrc) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'"
compare "triggers" \
  "SELECT c.relname, t.tgname, t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
    JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT t.tgisinternal"

# 7. The key the data was written with.
compare "encryption-key fingerprint" "SELECT id, fingerprint FROM encryption_key_check"

echo
if [ "$FAILS" -gt 0 ]; then
  echo "NOT IDENTICAL: $FAILS check(s) failed. Do not cut over."
  exit 1
fi
echo "IDENTICAL in every respect checked. Safe to cut over."
