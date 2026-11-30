# Install VoltLink with Docker Compose

One file, no `.env`, no build step. The stack pulls the published image, every
setting — the three secrets included — is a literal value in that file, and it
runs behind a Cloudflare Tunnel whose connector can live on another machine.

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

`POSTGRES_PASSWORD`, `JWT_SECRET` and `VL_MASTER_KEY` are literal values in the
SETTINGS block, so the file you just downloaded runs with no other input. They
are therefore identical on every install. **Before you put real data in, replace
them** — the block contains a one-line `sed` recipe that writes a copy with fresh
values, and the password must also appear in `DATABASE_URL`.

Keep a copy of `VL_MASTER_KEY`: it is the only thing that can decrypt the stored
provider tokens and TOTP secrets.

Rotating later means §10.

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

Back up the `voltlink_pgdata` volume **and** the three secret values from your
compose file: a dump without `VL_MASTER_KEY` cannot restore encrypted values.
See [BACKUP_RESTORE.md](BACKUP_RESTORE.md).

To upgrade: download the new `docker-compose.yml`, copy your `PUBLIC_URL`, the
three secrets and `DATABASE_URL` into it, then `docker compose pull &&
docker compose up -d --wait`. The schema migrates itself. Details and the two
v1.1.x migration cases: [UPGRADING.md](UPGRADING.md).

## 10. Rotating the secrets

Everything is in the one file, so rotation is an edit plus a restart:

1. **JWT_SECRET** — set a new `openssl rand -hex 32` value. Everyone is signed
   out; nothing is lost.
2. **VL_MASTER_KEY** — keep the old key and add a new one:
   `VL_MASTER_KEYS: 'v1:<old key>'`, `VL_MASTER_KEY: '<new key>'`,
   `VL_MASTER_KEY_VERSION: '2'`. Existing envelopes still decrypt with v1 while
   new ones use v2.
3. **POSTGRES_PASSWORD** — change it inside the database first, then in the file
   (both the password line and `DATABASE_URL`):

   ```bash
   docker compose exec postgres psql -U voltlink -d voltlink \
     -c "ALTER ROLE voltlink PASSWORD '<new password>'"
   ```

   then edit the file and `docker compose up -d`.

`docker compose up -d --wait` applies everything. The web role refuses to boot
with the v1.1.x published default secrets when `PUBLIC_URL` is not localhost.

## 11. Stop, reset, uninstall

```bash
docker compose down       # keeps the database volume
docker compose down -v    # deletes it — and with it everything in the database
```

Deleting the volume without keeping `VL_MASTER_KEY` means the data you backed up
can never be decrypted, so copy the three secret values out of the file first.

## 12. Troubleshooting

The roles fail closed with a message that names the fix. The common ones:

| Message                                                    | Meaning                                                                                                              |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `VL_MASTER_KEY must be 32 bytes when base64-decoded`       | A hand-edited master key is hex, not base64. Regenerate it with `docker compose run --rm secrets rotate`.            |
| `refusing to serve the published v1.1.x default secret(s)` | The install still uses the v1.1.x values. Replace them in the compose file (§10).                                    |
| `PUBLIC_URL must be an https:// URL in production`         | `PUBLIC_URL` is still the placeholder or plain http. Set the tunnel hostname.                                        |
| `TRUST_PROXY is unsafe`                                    | The bare boolean is refused at boot; use a hop count (`1`) or the connector's address.                               |
| `password authentication failed for user "voltlink"`       | `POSTGRES_PASSWORD` and the password inside `DATABASE_URL` differ, or the database was created with a different one. |

More: [TROUBLESHOOTING.md](TROUBLESHOOTING.md).
