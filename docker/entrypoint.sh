#!/bin/sh
# voltlink-entrypoint — role = first argument, else $VL_ROLE, else web.
# SECRETS_DIR (default /run/voltlink/secrets) is the one-shot `secrets` role's
# volume; the serving roles read their secrets from it here.
set -eu
role="${1:-${VL_ROLE:-web}}"
export VL_ROLE="$role"
# The healthcheck runs as a separate process: leave the resolved role where it
# can read it (tmpfs /tmp).
mkdir -p /tmp/voltlink 2>/dev/null && printf '%s' "$role" > /tmp/voltlink/role 2>/dev/null || true

secrets_dir="${SECRETS_DIR:-/run/voltlink/secrets}"

# Secrets live in a volume, never in a compose file and never in .env. This
# reads them into the environment of the roles that need them; nothing is
# echoed, so no value reaches a log, and `docker inspect` shows only the names.
# The `secrets` role itself writes that volume and must not read it here.
if [ "$role" != "secrets" ]; then
  if [ -z "${JWT_SECRET:-}" ] && [ -r "$secrets_dir/jwt_secret" ]; then
    JWT_SECRET="$(cat "$secrets_dir/jwt_secret")"
    export JWT_SECRET
  fi
  if [ -z "${VL_MASTER_KEY:-}" ] && [ -r "$secrets_dir/master_key" ]; then
    VL_MASTER_KEY="$(cat "$secrets_dir/master_key")"
    export VL_MASTER_KEY
  fi
  if [ -z "${VL_MASTER_KEY_VERSION:-}" ] && [ -r "$secrets_dir/master_key_version" ]; then
    VL_MASTER_KEY_VERSION="$(cat "$secrets_dir/master_key_version")"
    export VL_MASTER_KEY_VERSION
  fi
  # Previous master keys, so data sealed under an older version still decrypts.
  # NOTE the glob: `master_key_v*` also matches `master_key_version`, which then
  # entered the ring as "version:<n>" and every serving role died at boot with
  # `VL_MASTER_KEYS entry "version:1" must look like v1:<base64>`. Only a
  # numbered file is a key, so require a digit after `_v` and re-check the
  # suffix is all digits.
  if [ -z "${VL_MASTER_KEYS:-}" ]; then
    previous=""
    for f in "$secrets_dir"/master_key_v[0-9]*; do
      [ -r "$f" ] || continue
      n="${f##*_v}"
      case "$n" in '' | *[!0-9]*) continue ;; esac
      key="$(cat "$f")"
      if [ -n "$previous" ]; then
        previous="$previous,v$n:$key"
      else
        previous="v$n:$key"
      fi
    done
    if [ -n "$previous" ]; then
      VL_MASTER_KEYS="$previous"
      export VL_MASTER_KEYS
    fi
  fi
  # The database password only ever exists in the secret file; the connection
  # string is assembled here rather than written into a compose file.
  if [ -z "${DATABASE_URL:-}" ] && [ -z "${VOLTLINK_DATABASE_URL:-}" ] && [ -r "$secrets_dir/postgres_password" ]; then
    DATABASE_URL="postgresql://voltlink:$(cat "$secrets_dir/postgres_password")@${POSTGRES_HOST:-postgres}:${POSTGRES_PORT:-5432}/${POSTGRES_DB:-voltlink}"
    export DATABASE_URL
  fi
fi

# VOLTLINK_APP_DIR exists so a test can run this script with a stub `node` on
# PATH and read back the environment it exports; in the image it is unset.
cd "${VOLTLINK_APP_DIR:-/app/apps/api}"
case "$role" in
  web) exec node dist/index.cjs ;;
  worker) exec node dist/worker.cjs ;;
  scheduler) exec node dist/scheduler.cjs ;;
  status) exec node dist/statusServer.cjs ;;
  migrate) exec node dist/cli/migrate.cjs ;;
  secrets) exec node dist/cli/secrets.cjs "${2:-generate}" ;;
  selftest) exec node dist/cli/selftest.cjs ;;
  *) echo "[voltlink] unknown role '$role' (web|worker|scheduler|status|migrate|secrets|selftest)" >&2; exit 64 ;;
esac
