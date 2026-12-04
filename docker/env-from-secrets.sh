#!/bin/sh
# voltlink-env.sh — the secrets volume, turned into environment, ONCE.
#
# Sourced by BOTH docker/entrypoint.sh (which then starts the role) and
# docker/healthcheck.sh (which then probes it). It has to be shared: the
# healthcheck is a sibling process started by Docker, not a child of the role,
# so anything the entrypoint exports is invisible to it. When DATABASE_URL was
# a compose literal that did not matter; since v1.2.1 it is assembled here from
# the secret files, and a healthcheck that cannot see it can never pass — that
# is what left worker and scheduler "unhealthy" with `fails=3` in run
# 47273774507 while both were running happily.
#
# Nothing here echoes a value. Files are 0400 owned by the app uid, mounted
# read-only, so no secret is ever written to a compose file, an image layer or
# a log.
#
# voltlink_load_secrets <role>:
#   reads jwt_secret, master_key, master_key_version, the master_key_v<N> ring
#   and postgres_password into the environment, and does nothing for the role
#   that writes the volume. Values already in the environment win.

# The ring of previous master keys must contain numbered keys only. `master_key_v*`
# also matches `master_key_version` — the file that holds the NUMBER of the
# active key — which entered the ring as "version:<n>" and made every serving
# role die at boot with
#   VL_MASTER_KEYS entry "version:1" must look like v1:<base64>
# so require a digit after `_v` and re-check the suffix is all digits.
voltlink_load_secrets() {
  role="$1"
  secrets_dir="${SECRETS_DIR:-/run/voltlink/secrets}"
  [ "$role" = "secrets" ] && return 0
  [ -d "$secrets_dir" ] || return 0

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
  # VOLTLINK_DATABASE_URL is the compose file's "use an external database"
  # switch, and it has to be copied: core/db.ts, prisma/schema.prisma and the
  # healthcheck probe all read DATABASE_URL, so setting only this one left the
  # app with no database at all (review 2.8). An explicitly set DATABASE_URL
  # still wins, because that is what a debugger or a `docker run -e` would use.
  if [ -z "${DATABASE_URL:-}" ] && [ -n "${VOLTLINK_DATABASE_URL:-}" ]; then
    DATABASE_URL="$VOLTLINK_DATABASE_URL"
    export DATABASE_URL
  fi
  return 0
}
