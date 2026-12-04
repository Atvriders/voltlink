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

**Steps.** Download the new file and keep your `PUBLIC_URL` and any
provider/mail settings. **Choose your case below before you run `up`** — the
order matters, because `up` is what makes the `secrets` service write the
volume, and a wrong-order start can leave a value in it that your database
cannot open.

### Which case are you?

| your old install                            | case  | what you do first                             |
| ------------------------------------------- | ----- | --------------------------------------------- |
| ran with a `.env` holding the three values  | **a** | `secrets import` from that `.env`             |
| ran v1.1.x on its published defaults        | **b** | `secrets import` with the three public values |
| ran v1.2.0 exactly as shipped               | **c** | nothing — let the adoption run, then rotate   |
| kept your **own** values in the v1.2.0 file | **d** | `secrets import` with your own values         |

Only after your case's command succeeds do you run
`docker compose pull && docker compose up -d --wait`. The `secrets` service
writes the volume before `postgres` starts.

If you already ran `up` in the wrong order, nothing is lost: the volume holds
the _published_ v1.2.0 values, `migrate` failed with a password error, and
`secrets import` now replaces an adopted default — run your case's command and
then `up` again. `import` only ever refuses to overwrite a value that `generate`
or `rotate` created, because that value exists nowhere else.

### Case c — you ran v1.2.0 as shipped (no edits to the secrets)

That database was created with v1.2.0's published password. The `secrets`
service notices an existing `pgdata` and an empty volume, writes the v1.2.0
values so the database still opens, and prints a loud warning. The web role then
**refuses to serve them off-localhost**. Rotate immediately:

```bash
docker compose run --rm secrets rotate
docker compose up -d --wait --force-recreate
```

`--force-recreate` is not decoration: `up -d` leaves a running container alone
when its configuration has not changed, so web, worker and scheduler would keep
the old values in their environment. The rotation ALTERs the role first, so the
database agrees before the file does.

### Case b — you ran v1.1.x on the published defaults

v1.1.x shipped these values and your data is sealed with them:

```
POSTGRES_PASSWORD  0273562be8b07bd887cce80c59cc66e4
JWT_SECRET         c4ed0b963a2d89dad3387e59110914f76b9b48dc02864964559a4eb37a277049
VL_MASTER_KEY      7lJee8kLzmhXwiZ4unoDcNovLtdFe0kupkb3xXqTiRg=
```

Do **not** let the default adoption run first: it writes the v1.2.0 values,
which this database cannot open. Import the three values instead — they are
public, so this is a migration step, not a secret:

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

### Case d — you kept your own values in the v1.2.0 file

This is the same move as case a, with the values taken from the `settings:`
block of your old file rather than from a `.env`. It is the case a stack manager
makes common, and it is not optional: if you let the adoption run instead, the
volume gets the _published_ password and your database will not open.

```bash
# with the three values from your old file, in the shell of the moment:
docker compose run --rm -e POSTGRES_PASSWORD="$PG" -e JWT_SECRET="$JWT" -e VL_MASTER_KEY="$MK" secrets import
docker compose up -d --wait
```

On a stack manager (Portainer and similar) there is no
`docker compose run`; use the equivalent `docker run`, documented in
[DOCKER_COMPOSE.md](DOCKER_COMPOSE.md) §11, with the same three `-e` values.

**Carry your own edits over.** The new file is not your old one, and anything
you added to it is gone unless you put it back. For a Tesla install that is
usually two things, and the first one is not optional if Tesla is configured:

1. the public-key mount on `web` and the `tesla_public` volume — the new file
   ships both **commented out**, so uncomment them and keep the volume name the
   same (`<your stack>_tesla_public`) or the key will not be found;
2. any bind mount you added for a host directory the stack reads.

The migration `import` above only moves secrets. Mounts live in the file, and a
file that was rewritten from the download has none of yours.

### Rolling back

Roll back **only before rotating**, and only with the volume's values put into
the old file: after a `rotate` the v1.2.0 file's published password and single
master key no longer match the volume, so a plain v1.2.0 copy of the file is
_not_ a valid rollback. The database schema is forward-compatible only.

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
