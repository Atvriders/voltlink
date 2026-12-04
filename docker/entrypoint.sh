#!/bin/sh
# voltlink-entrypoint — role = first argument, else $VL_ROLE, else web.
#
# The secrets volume is read by docker/env-from-secrets.sh, which is shared with
# docker/healthcheck.sh: the healthcheck is a sibling process started by Docker,
# so nothing exported here would ever reach it. See that file for why it matters.
set -eu
role="${1:-${VL_ROLE:-web}}"
export VL_ROLE="$role"

# The healthcheck runs as a separate process: leave the resolved role where it
# can read it (tmpfs /tmp).
role_file="${VOLTLINK_ROLE_FILE:-/tmp/voltlink/role}"
if mkdir -p "$(dirname "$role_file")" 2>/dev/null; then
  printf '%s' "$role" > "$role_file" 2>/dev/null || true
fi

# VOLTLINK_ENV_LIB exists so a test can run this script outside the image; the
# image copies the library to /usr/local/bin/voltlink-env.sh.
# shellcheck disable=SC1090 # the path is a default that a test overrides
. "${VOLTLINK_ENV_LIB:-/usr/local/bin/voltlink-env.sh}"
voltlink_load_secrets "$role"

# VOLTLINK_APP_DIR is the same kind of seam: unset in the image.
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
