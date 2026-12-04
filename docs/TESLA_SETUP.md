# Tesla Fleet API setup (operator runbook)

VoltLink talks to Tesla through the official Fleet API. All vehicle commands
are signed by Tesla's `tesla-http-proxy` sidecar; nothing is called without the
proxy except `wake_up` and data endpoints.

## 2. The setup, in order

The rest of this file is detail. This is the order, and it matters: Tesla
verifies the domain by fetching a key that has to be served BEFORE you ask it to
register, and an account that is "connected" with no vehicles imported shows no
data.

| #   | Step                                                                                            | Where      |
| --- | ----------------------------------------------------------------------------------------------- | ---------- |
| 1   | Create the developer app, note the client ID and secret                                         | §3         |
| 2   | Make the key pair on the host (never in the image)                                              | §4         |
| 3   | Uncomment the mount and put the **public** key where the web role serves it                     | §4         |
| 4   | Check `https://<your host>/.well-known/appspecific/com.tesla.3p.public-key.pem` answers with it | §4         |
| 5   | Put the client ID, secret and redirect URI in the compose file                                  | §5         |
| 6   | Register the domain with Tesla, per region — Providers → **Register with Tesla**                | §6         |
| 7   | Set the Allowed Origin in the developer app, then connect an account                            | §6, §7     |
| 8   | Import the vehicles, pair the virtual key if commands are needed, watch the cost                | §7, §8, §9 |

Steps 3 and 4 exist because of one live failure worth remembering: with no mount,
`/.well-known` answers 404, Tesla's registration check fails, and the error you
see on the Providers page says the install is not registered — which reads like
the registration step is broken when the key was never served.

## 3. Developer app

1. Create an app on https://developer.tesla.com (verified email, MFA, business
   details). Request only `vehicle_device_data`, `vehicle_location`,
   `vehicle_cmds`, `vehicle_charging_cmds` — do not request `energy_*`.
2. Allowed origin: `https://<your host>`. Redirect URI:
   `https://<your host>/api/v1/providers/tesla/callback`.
3. Add a payment method and set a billing limit (the default limit is 0, and
   apps without a payment method are disabled).

## 4. Keys and public-key hosting

On the host (never in the image):

```bash
mkdir -p tesla/keys tesla/public tesla/proxy-tls
openssl ecparam -name prime256v1 -genkey -noout -out tesla/keys/fleet-key.pem
openssl ec -in tesla/keys/fleet-key.pem -pubout -out tesla/public/com.tesla.3p.public-key.pem
openssl req -x509 -nodes -newkey ec -pkeyopt ec_paramgen_curve:secp384r1 -pkeyopt ec_param_enc:named_curve \
  -subj '/CN=tesla-proxy' -addext 'subjectAltName=DNS:tesla-proxy' \
  -addext 'extendedKeyUsage=serverAuth' -addext 'keyUsage=digitalSignature,keyCertSign,keyAgreement' \
  -keyout tesla/proxy-tls/tls-key.pem -out tesla/proxy-tls/tls-cert.pem -sha256 -days 3650
chmod 0644 tesla/public/*.pem tesla/proxy-tls/tls-cert.pem
chown 65532:65532 tesla/keys/fleet-key.pem tesla/proxy-tls/tls-key.pem
chmod 0400 tesla/keys/fleet-key.pem tesla/proxy-tls/tls-key.pem
```

- The command key must be `prime256v1`; the proxy TLS key must be a different
  key (the proxy refuses to start otherwise).
- Back up `fleet-key.pem` with the database. Losing or rotating it forces every
  owner to re-pair.
- VoltLink serves the public key at
  `/.well-known/appspecific/com.tesla.3p.public-key.pem` (route wired before the
  SPA fallback). Keep it reachable — Tesla re-checks it.

### Put the public key where the web role serves it

The shipped `docker-compose.yml` carries this mount, commented out, on the `web`
service (and the `tesla_public` volume at the bottom of the file). Uncomment both
and create the volume with the key in it:

```bash
docker volume create voltlink_tesla_public
docker run --rm --user 0:0   -v voltlink_tesla_public:/run/voltlink/tesla \
  -v "$PWD/tesla/public:/src:ro" alpine \
  sh -c 'cp /src/com.tesla.3p.public-key.pem /run/voltlink/tesla/public-key.pem &&
         chmod 0644 /run/voltlink/tesla/public-key.pem'
```

The **private** key never goes into that volume — only the `.pub`. Then
recreate the stack (`docker compose up -d --wait --force-recreate`) and check
the URL above answers with the PEM before you register. A 404 there is the whole
cause of "this install is not registered with Tesla" on the Providers page.

On a stack manager, the equivalent is a bind mount into the same path, with an
absolute host path — Portainer runs the stack from its own directory, so a
relative `./tesla/...` lands in the wrong place:

```yaml
# under services.web
volumes:
  - /srv/voltlink/tesla/public/com.tesla.3p.public-key.pem:/run/voltlink/tesla/public-key.pem:ro
```

The key is read once per process and cached only when it loads, so a key that
appears after boot is served on the next request — no restart needed.

## 5. Environment

| Var                                           | Meaning                                                     |
| --------------------------------------------- | ----------------------------------------------------------- |
| `TESLA_CLIENT_ID` / `TESLA_CLIENT_SECRET`     | developer app credentials                                   |
| `TESLA_REDIRECT_URI`                          | `${PUBLIC_URL}/api/v1/providers/tesla/callback`             |
| `TESLA_TOKEN_URL`                             | `https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token` |
| `TESLA_AUTHORIZE_URL`                         | `https://auth.tesla.com/oauth2/v3/authorize`                |
| `TESLA_DEFAULT_AUDIENCE`                      | Fleet API base URL (NA or EU)                               |
| `TESLA_FLEET_BASE_NA` / `TESLA_FLEET_BASE_EU` | per-region bases                                            |
| `TESLA_PARTNER_DOMAIN`                        | host of `PUBLIC_URL`, lowercased                            |
| `TESLA_PUBLIC_KEY_FILE`                       | `/run/voltlink/tesla/public-key.pem`                        |
| `TESLA_COMMAND_PROXY_URL`                     | `https://tesla-proxy:4443` (empty ⇒ commands unsupported)   |
| `NODE_EXTRA_CA_CERTS`                         | `/run/voltlink/tesla/proxy-ca.pem`                          |

## 6. Partner registration

Start the proxy profile and register the partner account in every region of
operation (instance admin):

```bash
docker compose --profile tesla up -d
# via the API: POST /api/v1/admin/tesla/partner-registration {"regions":"na,eu"}
```

Two things must be true before you register, and both are in §4: the public key
is mounted where `web` serves it (the shipped compose file has the mount,
commented out), and `/.well-known/appspecific/com.tesla.3p.public-key.pem`
answers with that PEM. Tesla fetches the key while registering, so registering
first and mounting later fails the check and looks like a registration fault.

Register per region from the UI — **Providers → Register with Tesla** — or with
the API:

```bash
curl -X POST https://<your host>/api/v1/admin/tesla/partner-registration \
  -H 'content-type: application/json' -b cookies.txt \
  -d '{"regions":"na,eu"}'
```

The answer now carries Tesla's own status and error text per region, and the
same result is written to the audit log, so a refusal says _why_ (the usual one
is the key above not being served).

The profile mounts your `tesla/keys/fleet-key.pem` and the proxy CA
(`tesla/proxy-tls`) READ-ONLY into the **proxy** service. If the app roles also
need to trust the proxy's self-signed certificate, add the CA to the web and
worker services as well:

```yaml
# under services.web and services.worker
volumes:
  - /srv/voltlink/tesla/proxy-tls/tls-cert.pem:/run/voltlink/tesla/proxy-ca.pem:ro
environment:
  NODE_EXTRA_CA_CERTS: /run/voltlink/tesla/proxy-ca.pem
```

Use absolute host paths: Portainer runs the stack from its own project
directory, so a relative `./tesla/...` lands in the wrong place. Commands also
need `TESLA_COMMAND_PROXY_URL` (`https://tesla-proxy:4443`, the default in the
profile) — empty means Tesla commands stay unsupported.

## 7. Connecting an account

`POST /api/v1/providers/tesla/authorize {organizationId}` redirects to Tesla's
consent page with PKCE (S256) and a single-use, session-bound `state`. The
callback exchanges the code on fleet-auth, discovers the account region, and
stores rotating refresh tokens sealed at rest. Refresh happens under a row lock
minutes before expiry; `login_required` / `invalid_grant` mark the account
`reauth_required` with a Reconnect button.

After connecting, `POST /api/v1/providers/:accountId/import` lists vehicles
(paginated, no `vehicle_data` loop) and computes per-vehicle capabilities from
scopes, `vehicle_config`/`vehicle_state` and `fleet_status`.

## 8. Virtual keys

Vehicles with `vehicle_command_protocol_required: true` need the app's virtual
key. Readiness shows the pairing link
`https://tesla.com/_ak/<domain>?vin=<VIN>` (Tesla app 4.27.3+). Until the key is
paired, signed commands are disabled with `virtual_key_not_paired`.

## 9. Sleep and cost

Never poll `vehicle_data` on an asleep car. The planner asks the free vehicle
endpoint first and only reads telemetry when the car is actually online, so a
sleeping car is never woken. A `vehicle_data` call that comes back 408 is still
billable by Tesla's rules (any status below 500 counts), so the fetch time is
recorded before the call and the car drops straight to free probes until it
reports online again.

The scheduler separates two kinds of poll, and the difference is the whole cost
model:

|               | `state`                    | `vehicle_data`                      |
| ------------- | -------------------------- | ----------------------------------- |
| Endpoint      | `GET /vehicles/{vin}`      | `GET /vehicles/{vin}/vehicle_data`  |
| Cost          | free                       | $0.002 per request                  |
| Wakes the car | no                         | no, but it keeps an awake car awake |
| Used for      | every "is it there?" check | live telemetry only                 |

Default cadence, per vehicle:

| Situation                    | Action              | Cadence       |
| ---------------------------- | ------------------- | ------------- |
| Asleep / offline / unknown   | `state`             | 2 min / 5 min |
| **Just woke** (probe online) | `vehicle_data`      | immediately   |
| Moving                       | `vehicle_data`      | 60 s          |
| Charging                     | `vehicle_data`      | 180 s         |
| Sentry on                    | `vehicle_data`      | 30 min        |
| 0–5 min since activity       | `vehicle_data`      | 60 s          |
| 5–15 min since activity      | `vehicle_data`      | 10 min        |
| Parked, quiet 15–60 min      | `state`             | 10 min        |
| Parked, quiet > 60 min       | `state` (suspended) | 30 min        |
| Daily budget spent           | `state`             | 10 min        |

A car that comes back from `asleep` or `offline` is read **immediately**, not
after the next cadence tick. The phone key wakes the car as the driver walks up,
so that read can land just before the car is put in gear; the 60-second window
that follows is what catches the drive itself. It is bounded to five minutes, so
a wake never restarts a long billed cadence.

`suspended` is the battery guard as much as the money guard: an online Tesla
stays awake while it is being polled, so backing off lets it fall asleep on its
own. While a suspension runs the car still gets free probes every 2 minutes —
they cost nothing and do not keep it awake — so a car that wakes is seen at once.
The suspension ends with exactly one billed re-check when its 30 minutes are up,
and it clears itself: a car that stays awake is re-suspended rather than billed
again 60 seconds later.

A hard floor of 60 s between two billed requests applies to every state, so no
combination of driving, command and re-check can bill more than 60 times an
hour.

### A car that does not sleep

The free probe answers only online, asleep or offline: **it cannot see a
drive**. A car that stays awake while parked — Sentry mode, Camp or Dog mode,
plugged in with a weak sleep policy, or a third-party app that keeps waking it —
is therefore read on the re-check cadence, not the driving one.

What that means in practice, for such a car:

- a drive is **not missed**, but its first read can be late: measured over 300
  simulated days, 18–25 minutes after the wheels turn for 20–25 minute drives,
  and worse for 10-minute drives (a short drive can start and end between two
  re-checks);
- it costs about 50–90 billed reads a day, never more than the 150-request
  default cap;
- v1.2.0 read an awake parked car every 5 minutes instead, which is why this is
  a behaviour change and not a bug: that cadence never let the car sleep and
  spent the whole allowance by early afternoon.

A shorter re-check (15 minutes) removes most of the lateness and roughly doubles
the cost — 100–135 billed reads a day per awake car, so two such cars on one
account exceed the default cap. The 30-minute default is deliberate; change
`suspendSec` only if you accept that trade.

Every wake has a cost of its own. A 3-minute wake keeps the car awake for about
24 minutes afterwards, and during that time it is read at the driving cadence. A
car that wakes itself every two hours costs 75–82 billed reads a day and is
awake for about 4.8 hours of it. That is not a fault; it is what "keep the car
awake" means.

### Daily budget

`TESLA_DAILY_BUDGET_USD` caps billed `vehicle_data` requests per Tesla account
per UTC day, at $0.002 each. Empty means `0.30`, which is ~150 requests — about
$9.30 in a 31-day month, inside Tesla's $10 monthly discount. Set `0` to remove
the cap. The cap is enforced in the telemetry job: once it is reached the car
stays on free probes (`mode = budget_exhausted`) until the next UTC day.

Wakes ($0.02 each, 3/min/vehicle max) happen only for explicit user commands or
the explicit Wake control. A month of default one-car use is roughly
$10.20–$10.50 before the $10 discount, so the credit covers a car that sleeps
well and is slightly short of one that is driven every day. Tesla's own billing
limit is the backstop — and mind that exceeding it _disables the app and removes
Fleet Telemetry configurations permanently_, so set it above what you expect to
spend rather than at exactly $10.

## 10. Live acceptance (requires real credentials — blocked locally)

The live run (L2207-2228) needs a real Tesla with owner access: connect with
PKCE, tamper-test PKCE enforcement, import, confirm capabilities, leave the car
asleep 1 h and verify 0 `wake_up`/0 `vehicle_data` in the usage page, verify
battery/charging/location, run `flash_lights` (accepted, not_observable) and
`lock` (confirmed), stop the proxy and confirm readiness goes red, then
disconnect. Status: **Blocked by external credentials**.
