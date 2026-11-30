# Upgrading

## To v1.2.0 — one file, secrets inside it

v1.2.0 changes how VoltLink is installed. The production file is
`docker-compose.yml`, it is self-contained, and it holds every setting — the
three secrets included. There is no env file, no interpolated variable and no
second file to download.

**What changed**

| Before (v1.1.x)                                                                                | v1.2.0                                                                                                                  |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `compose.production.yml` was the production file                                               | `docker-compose.yml` is; `compose.production.yml` is a **shim** (`name` + `include`) that goes away in the next release |
| `.env` overrode `${VAR}` defaults                                                              | no env file; settings are literal values, and a stray `.env` cannot change anything                                     |
| `docker-compose.tunnel.yml` added `PUBLIC_URL`/`TRUST_PROXY`                                   | deleted; `web` publishes `0.0.0.0:3110` and `TRUST_PROXY` is `1` by default                                             |
| `VOLTLINK_IMAGE_TAG`, `VOLTLINK_IMAGE_DIGEST`, `VOLTLINK_BIND_ADDRESS`, `VOLTLINK_STATUS_PORT` | removed; use the platform default or edit the file                                                                      |
| secrets were published defaults in the file                                                    | the file ships its own values, which you should replace (SETTINGS block recipe)                                         |

**Steps**

1. Download the new file:
   `curl -fsSL https://raw.githubusercontent.com/Atvriders/voltlink/v1.2.0/docker-compose.yml -o docker-compose.yml`
2. Carry your values across (the two cases below).
3. `docker compose pull && docker compose up -d --wait`.

### Case a — your old install had a `.env`

Copy each value from the old `.env` into the new file's SETTINGS block:
`POSTGRES_PASSWORD` (also inside `DATABASE_URL`), `JWT_SECRET`, `VL_MASTER_KEY`,
plus `PUBLIC_URL`, and any provider/mail settings you had set. Keep the old
`.env` until the new stack is healthy, then delete it — nothing reads it any
more.

The database password must stay the one the cluster was created with, or every
connection fails.

### Case b — your old install ran on the published defaults

v1.1.x shipped these three values, and your data is sealed with them:

```
POSTGRES_PASSWORD  0273562be8b07bd887cce80c59cc66e4
JWT_SECRET         c4ed0b963a2d89dad3387e59110914f76b9b48dc02864964559a4eb37a277049
VL_MASTER_KEY      7lJee8kLzmhXwiZ4unoDcNovLtdFe0kupkb3xXqTiRg=
```

Put them into the new file (they are public, so this is a migration step, not a
secret) and start the stack. When `PUBLIC_URL` is not localhost the web role
refuses to boot and names the reason: it will not serve the published defaults.
Replace them as described in §10 of [DOCKER_COMPOSE.md](DOCKER_COMPOSE.md) — a
new JWT secret, the old master key kept as `v1` with a new active `v2`, and
`ALTER ROLE` for the database password. Then `docker compose up -d --wait`.

### Rolling back

The shim keeps `-f compose.production.yml` working for one release, and the
previous image still runs, so a v1.1.2 copy of the file is a valid rollback. The
database schema is forward-compatible only.

## To v1.1.0

- VoltLink moved to a four-role image (`web`, `worker`, `scheduler`, `status`).
  An install from v1.0.0 must be recreated; the schema migrates on boot.
- The first-run setup token replaced the old "first account becomes owner" flow.

## To v1.0.0

Initial release.
