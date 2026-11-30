# Quick start

The short version of [DOCKER_COMPOSE.md](DOCKER_COMPOSE.md). One file, no env
file, ~5 minutes.

## 1. Requirements

- Docker Engine 24+, Compose **v2.24+**.
- 2 GB RAM and ~1 GB disk free.
- A hostname for your tunnel, e.g. `voltlink.example.com`.

## 2. Get the file

```bash
curl -fsSL https://raw.githubusercontent.com/Atvriders/voltlink/v1.2.0/docker-compose.yml -o docker-compose.yml
```

## 3. Set your public address

```bash
sed -i 's|^  PUBLIC_URL: .*|  PUBLIC_URL: https://voltlink.example.com|' docker-compose.yml
```

That is the only required edit. Replace the placeholder with the hostname the
tunnel will serve.

## 4. Start

```bash
docker compose up -d --wait
```

Everything else — including the three secrets — is already in the file. Replace
those three values before you put real data in (the SETTINGS block has the
recipe).

## 5. First-run setup

```bash
docker compose logs web | grep 'first-run setup token' | tail -1
```

Open `PUBLIC_URL`, paste the token, create the administrator.

## 6. Point the tunnel at it

- Public hostname: your hostname.
- Service: `HTTP` → `http://<this host's LAN address>:3110`.

Firewall 3110 to the connector's address, and read §3 of the full guide about
`TRUST_PROXY`.
