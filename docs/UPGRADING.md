# Upgrading

## To the next release — secrets leave the file

This release finishes what v1.2.0 started. The production file is still one
`docker-compose.yml` with no `.env`, but it no longer contains a secret: a
one-shot `secrets` service generates `POSTGRES_PASSWORD`, `JWT_SECRET` and
`VL_MASTER_KEY` into the `voltlink_secrets` volume on first start, and every
role reads them from there. `PUBLIC_URL` is the only required edit again.

**Why:** v1.2.0 shipped the same three values in every download. Anyone with a
database dump from any install could decrypt its provider tokens and TOTP
secrets.

| v1.2.0                                             | this release                                                            |
| -------------------------------------------------- | ----------------------------------------------------------------------- |
| the three secrets were literals in the file        | generated on first start into the `secrets` volume; the file holds none |
| `DATABASE_URL` was built from that literal         | assembled by the entrypoint from the password file                      |
| rotation meant editing the file, then `ALTER ROLE` | `docker compose run --rm secrets rotate`                                |
| backup = `pgdata` + three values copied by hand    | backup = `pgdata` + `secrets` (both volumes, together)                  |

**Steps.** Download the new file, keep your `PUBLIC_URL` and any provider/mail
settings, then `docker compose pull && docker compose up -d --wait`. The
`secrets` service writes the volume before `postgres` starts.

### Case c — you ran v1.2.0 as shipped (no edits to the secrets)

That database was created with v1.2.0's published password. The `secrets`
service notices an existing `pgdata` and an empty volume, writes the v1.2.0
values so the database still opens, and prints a loud warning. The web role then
**refuses to serve them off-localhost**. Rotate immediately:

```bash
docker compose run --rm secrets rotate
docker compose up -d --wait
```

The rotation ALTERs the role first, so the database agrees before the file does.

### Case b — you ran v1.1.x on the published defaults

v1.1.x shipped these values and your data is sealed with them:

```
POSTGRES_PASSWORD  0273562be8b07bd887cce80c59cc66e4
JWT_SECRET         c4ed0b963a2d89dad3387e59110914f76b9b48dc02864964559a4eb37a277049
VL_MASTER_KEY      7lJee8kLzmhXwiZ4unoDcNovLtdFe0kupkb3xXqTiRg=
```

Do **not** let the default adoption run: it writes the v1.2.0 values, which
this database cannot open. Import the three values instead — they are public, so
this is a migration step, not a secret:

```bash
docker compose run --rm -e POSTGRES_PASSWORD=0273562be8b07bd887cce80c59cc66e4 -e JWT_SECRET=c4ed0b963a2d89dad3387e59110914f76b9b48dc02864964559a4eb37a277049 -e VL_MASTER_KEY=7lJee8kLzmhXwiZ4unoDcNovLtdFe0kupkb3xXqTiRg= secrets import
docker compose up -d --wait
```

Then rotate, exactly as in case c.

### Case a — your old install had a `.env`

Import its three values the same way, from the old file:

```bash
set -a; . ./.env; set +a
docker compose run --rm -e POSTGRES_PASSWORD -e JWT_SECRET -e VL_MASTER_KEY secrets import
docker compose up -d --wait
```

Copy `PUBLIC_URL` and any provider/mail settings into the new file by hand. Keep
the old `.env` until the stack is healthy, then delete it — nothing reads it any
more, and the next release refuses to start with one next to the file.

### Rolling back

The shim keeps `-f compose.production.yml` working for one release, and the
previous image still runs, so a v1.2.0 copy of the file is a valid rollback. The
database schema is forward-compatible only.

## To v1.2.0 — one file, no `.env`

v1.2.0 made the production file self-contained: no env file, no interpolated
variable, no second file to download. It still carried the three secrets as
literals; the next release moved those into the `secrets` volume (above).

## To v1.1.0

- VoltLink moved to a four-role image (`web`, `worker`, `scheduler`, `status`).
  An install from v1.0.0 must be recreated; the schema migrates on boot.
- The first-run setup token replaced the old "first account becomes owner" flow.

## To v1.0.0

Initial release.
