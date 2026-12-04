# Install VoltLink with Docker Compose

One file, no `.env`, no build step. The stack pulls the published image, every
setting is a literal value in that file — and **no secret is**: the three of them
are generated on first start into a volume. It runs behind a Cloudflare Tunnel
whose connector can live on another machine.

## 1. Requirements

- Docker Engine 24+ with Compose **v2.24 or newer** (the production file uses
  YAML anchors and healthchecks; `docker compose version` prints it).
- 2 GB RAM free, ~1 GB disk for the image plus the growth of your own data.
- A hostname for the tunnel, e.g. `voltlink.example.com`.
- Nothing else: PostgreSQL and Redis run as containers on an internal network.

## 2. Get the file

One file is the whole stack. Download it from the release tag so the file and
the image version always match:

<!-- run: get-file -->

```bash
curl -fsSL https://raw.githubusercontent.com/Atvriders/voltlink/v1.2.0/docker-compose.yml -o docker-compose.yml
```

`compose.production.yml` still exists for one release as a shim
(`name` + `include: [docker-compose.yml]`) so an install that runs
`-f compose.production.yml` keeps working; it goes away in the next release.
See [UPGRADING.md](UPGRADING.md).

## 3. Set your public address

Open `docker-compose.yml` and set `PUBLIC_URL` in the SETTINGS block at the top.
It is the only required edit: links, cookies, passkeys and provider callbacks
are all derived from it.

<!-- run: set-public-url -->

```bash
sed -i 's|^  PUBLIC_URL: .*|  PUBLIC_URL: https://voltlink.example.com|' docker-compose.yml
```

Replace the placeholder with your tunnel's hostname. Leaving the placeholder
serves broken links, so the file ships no convenient guess.

In the same block, `TRUST_PROXY` decides which peers may set
`X-Forwarded-For`/`-Proto`. It ships as `1` — one proxy hop, the tunnel
connector. When you know the connector's address, prefer it:
`TRUST_PROXY: '192.0.2.10'` or a CIDR list such as `198.51.100.0/24`, and
firewall port 3110 to that address. The literal `true` is refused at boot: it
would let any client choose its own address and defeat per-IP rate limits.

## 4. Start

<!-- run: up -->

```bash
docker compose up -d --wait
```

What starts, in order: `secrets` (one-shot) → `postgres` → `migrate` (one-shot)
→ `web`, `worker`, `scheduler`. `--wait` returns when every long-running role is
healthy.

`web` publishes `0.0.0.0:3110` so a connector on another machine can reach it;
nothing else is published. For a localhost-only trial change that line to
`'127.0.0.1:3110:3000'` and set `PUBLIC_URL: http://localhost:3110` plus
`VL_ALLOW_INSECURE_HTTP: 'true'`.

### The three secrets

`POSTGRES_PASSWORD`, `JWT_SECRET` and `VL_MASTER_KEY` are **not** in the file.
The one-shot `secrets` service creates them on the first `up`, into the
`secrets` volume, and every other role reads them from there. Nothing is
echoed, so no value reaches a log or `docker inspect`, and two installs of the
same file share nothing.

There is no step here: `up` is the whole install. The rules that matter:

- **The secrets are created once, before the database.** Re-running `up` never
  replaces them.
- **Back up the `secrets` volume with the database.** `VL_MASTER_KEY` is the
  only thing that can decrypt the stored provider tokens and TOTP secrets, and
  `POSTGRES_PASSWORD` is the only thing that opens the database.
- **Replacing them later is a rotation, not an edit** — §10 has the command, and
  it changes the database password inside the running server first. Editing a
  value on disk does not change the password postgres already has.

## 5. First-run setup

The web role prints a one-time setup token at boot:

<!-- run: token -->

```bash
docker compose logs web | grep 'first-run setup token' | tail -1 | awk '{print $NF}'
```

Open the URL you set as `PUBLIC_URL`, paste the token into the setup form, and
create the first administrator. The token is single-use.

## 6. Cloudflare Tunnel

The connector runs wherever you like — another machine on the same network is
the common case. This install publishes the origin on port 3110, and the
tunnel's public hostname points at it:

- **Public hostname:** `voltlink.example.com`
- **Service:** type `HTTP`, URL `http://192.0.2.10:3110` — this host's LAN
  address. (Documentation addresses are used throughout this guide; substitute
  your own.)

Then keep `TRUST_PROXY` as described in §3, and firewall port 3110 so only the
connector can reach it. That is the whole configuration: the app sees
`X-Forwarded-Proto: https` through the connector and keeps the session cookie.

If the connector runs in a container **on this same host**, you do not need the
LAN port at all: put it on the `voltlink_internal` network with a shared alias
and point the tunnel at `http://web:3000`, then change `web`'s `ports:` line to
bind `127.0.0.1` only (or remove it).

## 7. Optional extras

**Status page** — an independent public role on its own port, `--profile status`,
published at `127.0.0.1:3001`. Change that line to `'0.0.0.0:3001:3001'` if the
tunnel should reach it too.

**Tesla Fleet API proxy** — see [TESLA_SETUP.md](TESLA_SETUP.md); the profile is
`tesla` and the app roles reach the proxy over the shared `egress` network.

## 8. Reverse proxies other than a tunnel

Caddy or nginx in front of the port works exactly as before:

```
voltlink.example.com {
    reverse_proxy 127.0.0.1:3110
}
```

Set `TRUST_PROXY` to the proxy's address (or `1` for a single hop), and set
`PUBLIC_URL` to the public https URL.

## 9. Backups and upgrades

Back up the `voltlink_pgdata` **and** `voltlink_secrets` volumes together: a
dump without `VL_MASTER_KEY` cannot restore encrypted values, and without
`POSTGRES_PASSWORD` the restored database does not open. See
[BACKUP_RESTORE.md](BACKUP_RESTORE.md).

To upgrade: download the new `docker-compose.yml`, copy your `PUBLIC_URL` and
any other setting you changed into it. **Pick your case in
[UPGRADING.md](UPGRADING.md) before you run `up`** — case a, b, c or d decides
what you run first — then `docker compose pull && docker compose up -d --wait`.
From this release on there are no secrets to copy: they live in the `secrets`
volume, and the new file reads the same one. The schema migrates itself.

## 10. Rotating the secrets

Rotation is one command, and it does the database first because the password
inside postgres is the one that counts:

```bash
docker compose run --rm secrets rotate
```

It ALTERs the role with a fresh password, then replaces `postgres_password`,
`jwt_secret` and `master_key` in the volume, keeping the old master key as the
previous version so data sealed under it still decrypts. Everyone is signed
out; nothing is lost. Finish with
`docker compose up -d --wait --force-recreate` so the roles pick up the new
values — plain `up -d` leaves a running container alone when its configuration
has not changed, and the old values stay in its environment.

`docker compose run --rm secrets rotate-postgres` rotates only the database
password.

**Editing a value on disk is not rotation.** postgres applies its password only
when it creates the database; after that, a different value in the volume makes
the app fail with `password authentication failed` while the database itself is
fine. Use the command above.

Some stack managers (Portainer among them) restore the previous stack file when
a deploy fails. After a failed edit, the file and the volumes can therefore
disagree — check `docker compose exec postgres psql -U voltlink -d voltlink -c
'\du'` rather than trusting the file.

The web role refuses to boot on any published default secret when `PUBLIC_URL`
is not localhost, which is what catches an install that was restored from an
old file.

## 11. No `docker compose`? Stack managers and plain Docker

Portainer, TrueNAS, Synology and similar tools run the containers but cannot run
`docker compose run`, which is what `secrets import` and `secrets rotate` use.
The same one-shot roles work through `docker run`. Set the image to the one your
stack runs, and the project name to your stack's, so the volumes resolve:

```bash
PROJECT=voltlink                          # your stack's project name
IMAGE=ghcr.io/atvriders/voltlink:v1.2.0   # the image your stack file uses

# One-time import, with the values from your old file (UPGRADING.md, case a/d):
docker run --rm --user 0:0 --network "${PROJECT}_internal" \
  -v "${PROJECT}_secrets:/run/voltlink/secrets" \
  -e POSTGRES_HOST=postgres -e SECRETS_DIR=/run/voltlink/secrets \
  -e POSTGRES_PASSWORD="$PG" -e JWT_SECRET="$JWT" -e VL_MASTER_KEY="$MK" \
  "$IMAGE" secrets import

# Rotation: the database password first, then every file.
docker run --rm --user 0:0 --network "${PROJECT}_internal" \
  -v "${PROJECT}_secrets:/run/voltlink/secrets" \
  -e POSTGRES_HOST=postgres -e SECRETS_DIR=/run/voltlink/secrets \
  "$IMAGE" secrets rotate
```

`--user 0:0` is not optional. The image runs as uid 10001, but the secrets
volume belongs to root, and the role writes each file mode 0400 and then hands
it to uid 10001 — that `chown` needs root. The compose file's `secrets` service
says the same thing with `user: '0:0'`. Without the flag the command fails with
`EPERM` and writes nothing.

The network only has to exist, not to be reachable from outside: your stack's
`up` creates it as `<project>_internal`. If you are importing before that first
`up` — the order UPGRADING.md asks for — and the name is not there yet, create
it yourself: `docker network create "${PROJECT}_internal" --internal`.

Then recreate the app containers from the stack manager's UI — "recreate", not
"restart": `rotate` changes the volume, and a restarted container keeps the old
values in its environment.

**A bind-mounted database needs one more line.** If your stack file mounts a
host directory for `pgdata` instead of a named volume, mount that same directory
**read-only** into the `secrets` service as well:

```yaml
secrets:
  volumes:
    - secrets:/run/voltlink/secrets
    - <your pgdata bind>:/var/lib/postgresql/data:ro
```

The service uses that read-only mount for one thing: to notice that a database
already exists. Without it the service sees an empty `pgdata`, decides this is a
fresh install, generates new secrets, and the database rejects them — which
looks exactly like a wrong password.

## 12. Stop, reset, uninstall

```bash
docker compose down       # keeps the database and secrets volumes
docker compose down -v    # deletes both — and everything in the database with them
```

Deleting the volumes without a backup of `secrets` means the data you backed up
can never be decrypted, so back up both volumes together (§9).

## 13. Troubleshooting

The roles fail closed with a message that names the fix. The common ones:

| Message                                              | Meaning                                                                                                                                                 |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VL_MASTER_KEY must be 32 bytes when base64-decoded` | A hand-edited master key is hex, not base64. Regenerate it with `docker compose run --rm secrets rotate`.                                               |
| `refusing to serve the published default secret(s)`  | The volume still holds a value VoltLink published (v1.1.x or v1.2.0). Run `docker compose run --rm secrets rotate` (§10).                               |
| `PUBLIC_URL must be an https:// URL in production`   | `PUBLIC_URL` is still the placeholder or plain http. Set the tunnel hostname.                                                                           |
| `TRUST_PROXY is unsafe`                              | The bare boolean is refused at boot; use a hop count (`1`) or the connector's address.                                                                  |
| `password authentication failed for user "voltlink"` | The database was created with a different password than the volume holds — typically a restored `pgdata` or a v1.2.0 install upgraded without `import`. |

More: [TROUBLESHOOTING.md](TROUBLESHOOTING.md).
