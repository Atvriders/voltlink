#!/bin/sh
# voltlink-healthcheck — probes the readiness of the role that is actually running.
#
# It reads the secrets volume itself, through the same library the entrypoint
# uses, because Docker starts this as a SIBLING process: nothing the entrypoint
# exports into the role reaches here. Before v1.2.1 DATABASE_URL was a compose
# literal, so the worker/scheduler probe reached Postgres by accident; once §2
# started assembling that URL from the secret files, the probe had no
# DATABASE_URL at all and could never pass — run 47273774507 showed worker and
# scheduler "unhealthy, fails=3" while both were running and logging normally.
set -eu
# shellcheck disable=SC1090 # the path is a default that a test overrides
. "${VOLTLINK_ENV_LIB:-/usr/local/bin/voltlink-env.sh}"
role="$(cat "${VOLTLINK_ROLE_FILE:-/tmp/voltlink/role}" 2>/dev/null || printf '%s' "${VL_ROLE:-web}")"
voltlink_load_secrets "$role"
probe() {
  node -e "fetch('http://127.0.0.1:'+process.argv[1]+process.argv[2],{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" "$1" "$2"
}
case "$role" in
  web) probe "${PORT:-3000}" /readyz ;;
  status) probe "${STATUS_PORT:-3001}" /healthz ;;
  worker|scheduler)
    # I-HEALTH: verify the role's REAL heartbeat (workerBeat/schedulerBeat
    # recorded for /admin/health) with a freshness bound, and fail when
    # REDIS_URL is missing. The probe also pings Redis.
    exec node /app/healthcheck-probe.mjs "$role"
    ;;
  migrate|selftest) exit 0 ;;
  *) exit 1 ;;
esac
