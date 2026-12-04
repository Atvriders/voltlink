# Changelog

All notable changes to VoltLink are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- A car that stays awake while parked (Sentry, Camp or Dog mode, or one that
  simply does not sleep) is now read on the 30-minute re-check instead of every
  five minutes. Its drives are not missed, but the first read can be 18–25
  minutes late, and it costs about 50–90 billed reads a day instead of spending
  the whole allowance before noon. `docs/TESLA_SETUP.md` §7 states the limit,
  the alternatives and what each wake costs, and a unit test pins the bound so
  it cannot get worse silently.

### Fixed

- The `migrate` role prints an actionable message when the database rejects
  the password (`28P01`), naming the two places the password lives, the
  `pgdata` volume that may have been created with an older one, and the
  `down -v` escape hatch — instead of a raw driver dump.
- Polling a parked car no longer costs money or keeps it awake. The `quiet`
  branch of the planner was unreachable (the job passed `lastActivityAt = now`
  on every fetch), so an online parked car was billed at `vehicle_data` every
  five minutes indefinitely, and `suspendedUntil` was never written, so the
  suspension could not happen. `lastActivityAt` is now written only when the
  car is actually driving, charging or in sentry, the quiet window (15 min) and
  the suspension (60 min) work, and both use the free `/vehicles/{vin}` probe.
- A suspension now ends. The planner consumed an expired suspension as a billed
  re-check but could not clear the stored value, so after the first suspension a
  car that stayed awake was billed every 60 s until the daily allowance was
  spent — and every drive after that was served by free probes only.
- A car that wakes from `asleep`/`offline` is read immediately instead of being
  suspended again, with a bounded five-minute 60-second window behind it so a
  drive that starts seconds after the wake is still recorded.
- The planner's charging branch never matched: `mapVehicleData` emits
  `charging`/`starting`, the planner compared `Charging`/`Starting`.
- A billed `vehicle_data` fetch is now honoured as a distinct action: `state`
  plans run the unbilled connectivity probe and read no telemetry, instead of
  calling `vehicle_data` anyway.
- An asleep car no longer stays due: the `vehicle_asleep` path wrote no
  `nextPollAt`, so every scheduler tick re-enqueued it (up to ~2,880 free
  requests a day per vehicle).
- `TESLA_DAILY_BUDGET_USD` is enforced. It was parsed and never read; it now
  caps billed `vehicle_data` requests per account per UTC day (empty ⇒ `0.30`,
  ≈150 requests; `0` ⇒ unlimited) and drops the car to free probes when spent.
- A hard floor of 60 s between two billed fetches applies to every plan, so no
  combination of driving, pending commands and re-checks can bill faster.
- `docs/TESLA_SETUP.md` §3 claimed the tesla profile mounted the public key and
  proxy CA into the app roles. It does not; the section now shows the mounts an
  operator has to add, without which the well-known public-key route 404s.

### Changed

- **No secret is in `docker-compose.yml` any more.** A one-shot `secrets` service creates
  `POSTGRES_PASSWORD`, `JWT_SECRET` and `VL_MASTER_KEY` in a `secrets` volume on first start;
  postgres reads `POSTGRES_PASSWORD_FILE` and every other role mounts the volume read-only, so
  the file a user downloads shares no secret with anyone. `PUBLIC_URL` is the only required
  edit again, and rotation is `docker compose run --rm secrets rotate`.
- An install that ran v1.2.0 as shipped is adopted, not broken: when `pgdata` exists and the
  volume is empty the v1.2.0 values are written so the database still opens, the role warns
  loudly, and the web role refuses to serve them off-localhost until `rotate` runs. v1.1.x
  installs `import` their `.env` (or the published defaults) instead, because their 32-character
  password cannot be told apart from v1.2.0's in `pgdata`.
- The boot refusal now names the release whose default is in use, and both published sets
  (v1.1.x and v1.2.0) are recognised.
- `check:compose` fails if any secret reappears in any compose file, and `check:docs` fails if a
  documented `docker compose run|exec <service>` names a service the file does not define — the
  guide told operators to run a removed `secrets` service for a whole release.

### Security

- `dompurify` 3.5.1. A high-severity advisory landed against `<= 3.4.18` on
  2026-12-04 and the `npm audit --audit-level=high` gate in `checks` failed on
  it. Seven moderate findings remain, all in dev-only tooling
  (`@gltf-transform/cli` → `glob`/`minimatch`/`caporal`, and the vitest 4.x
  family); none is reachable from the server or the shipped bundle.

## [1.2.0] — 2026-12-03

One file, secrets in it, tunnel-ready defaults.

The install is one file. `docker-compose.yml` is the production file: it pulls
the published image, holds every setting — the three secrets included — as a
literal value, and needs no `.env` and no second file.
`docker compose up -d --wait` is the whole install.

### Changed

- **Single production file.** `docker-compose.yml` is self-contained; the
  `include:` indirection is gone. Every user setting is a literal in one marked
  SETTINGS block with a comment on each value, and there is no `${...}`
  interpolation anywhere, so a stray `.env` or shell variable cannot change a
  setting.
- **`compose.production.yml` is a one-release shim** (`name` + `include`) so an
  install that still passes `-f compose.production.yml` keeps working. It is
  removed in the next release.
- **`docker-compose.tunnel.yml` is deleted.** Its settings are the defaults:
  `web` publishes `0.0.0.0:3110` and `TRUST_PROXY` is `1`.
- **Removed compose variables:** `COMPOSE_FILE` in a `.env`,
  `VOLTLINK_IMAGE_TAG`, `VOLTLINK_IMAGE_DIGEST`, `VOLTLINK_BIND_ADDRESS`,
  `VOLTLINK_STATUS_PORT`, `VOLTLINK_DATABASE_URL`. `.env.example` is deleted.
- **Secrets ship in the file.** `POSTGRES_PASSWORD`, `JWT_SECRET` and
  `VL_MASTER_KEY` are literal values so a download runs immediately; the
  SETTINGS block carries a one-line recipe that writes a copy with fresh ones,
  and the guide says to use it before storing real data.
- **Boot refuses the v1.1.x published defaults** when `PUBLIC_URL` is not
  localhost, and names the rotation section of the guide.

### Security

- A 32-character hex `VL_MASTER_KEY` is rejected with its decoded length and
  the generator to use; `check:compose` replays the same rule against the
  shipped value, plus `JWT_SECRET` length, `POSTGRES_PASSWORD` length and a
  matching `DATABASE_URL`.
- New `check:addresses` gate: no RFC 1918 address and no absolute home or
  handoff path in any tracked file. It found a real LAN address that had
  shipped in v1.1.2's guide.
- `tag-release` writes the version tag (it needed `packages: write` and a ghcr
  login before v1.1.1).

## [1.1.2] — 2026-11-28

### Added

- `docker-compose.tunnel.yml`: an opt-in overlay for a Cloudflare Tunnel whose
  connector runs on another machine (`PUBLIC_URL` required, `TRUST_PROXY=1`).

### Fixed

- `VL_MASTER_KEY must be 32 bytes when base64-decoded` now reports the decoded
  length and the character count and names `openssl rand -base64 32`, instead
  of a message that reads like an application bug.
- `check:compose` replays the runtime secret validators against the shipped
  defaults, so a compose file that cannot boot can no longer pass the gate.

## [1.1.1] — 2026-11-27

### Fixed

- `tag-release` failed with `401 Unauthorized` on every tag: the job wrote a
  manifest with `packages: read` and no registry login.
- The image build failed scans on `libpam*` and `libzstd1`: the pinned base
  digest predates bookworm-security updates, so the fixed versions are
  installed explicitly rather than ignored.
- `verify-published` and `tag-release` read the image's version/revision
  labels from the pulled image config; `buildx imagetools` has no
  `.Image.Labels` template field, so the old check could never pass.
- The healthcheck freshness test read the clock twice per assertion and failed
  at random under load.

## [1.1.0] — 2026-11-20

The round-2 verification release. v1.0.0 could not complete first-run setup
by following its own docs (no setup token was generated and the web UI had no
field for one) — that, plus the whole round-2 review corpus, is fixed here.

> **Errata (2026-11-24):** the v1.1.0 tag failed CI — main run 44802966345
> and tag run 44802968208 both red (prettier gate 37 files, unit-int 0
> tests, migrations tag-config error, e2e/image/publish/promote skipped).
> It was tagged before the main run and beyond the owner's pre-approval,
> and it is **not a release** — no image was published and no GitHub
> Release exists. The round-2 corpus was not fixed: 220 of 253 rows were
> open at tag time, R8/R9 were open, and the format and lint gates failed.
> Fixed forward in v1.1.1.

### Fixed

- **First-run setup (R2-01/R2-20):** the web role now logs the one-time setup
  token at boot and the Setup UI accepts it, so a fresh install following
  README/QUICK_START reaches the register page.
- **Command history (TI-44):** `VehicleCommand.vehicleId` is nullable with
  `onDelete: SetNull` — deleting a vehicle no longer erases its command
  history, and orphaned commands are ended `failed` with an audit event.
- **Automation retries (TI-13):** per-action retry — successful actions run
  exactly once, only failing actions re-run.
- **SSE revocations (R2-31):** password change, password reset and admin
  suspend publish session revocations to live streams.
- **Admin visibility (R2-35):** non-admin users get a 403 card and a hidden
  Administration nav; `/auth/me` carries `isInstanceAdmin`.
- **Tessie/Tesla contracts (R2-32):** documented guide-02 routes, query
  params, and speed-limit PIN handoff through a one-time encrypted secret.
- **Asset validation (R2-63):** glTF validation runs before loading; broken
  GLBs are SPEC_INVALID findings, never crashes.
- **3D pipeline (R2-15/R2-39):** the charging pulse reaches the connector's
  descendant meshes (no more per-frame TypeErrors for charging vehicles);
  the parent-inverse fix + a below-ground validator rule regenerated every
  GLB so door windows sit above the ground plane.
- **Viewer (R2-43/R2-61/R2-62):** orbit/zoom no longer snaps back after the
  first user input; no 404 HEAD fires before the staged manifest resolves;
  low/medium presets now use the `_lod2`/`_lod` variants and the unused `ao`
  preset flag is gone.
- **A11y:** account menu and vehicle switcher names match their visible
  labels, the Settings link is a 24 px target, passkey empty state lists
  correctly, showroom class labels clear contrast — axe is green across all
  five themes on every core page.
- **Admin health (NEW-10):** migration status resolves across flat and
  nested dist layouts.
- **Docs truth:** `SECURITY.md` states the real npm audit figures.

### Changed

- Demo/visual determinism for the e2e visual suite: `VL_DEMO_FROZEN_AT`
  freezes the demo sim and the seeded demo world, with dynamic-region masks,
  so the committed pixel baselines are stable across runs.
- `package-lock.json` after the non-breaking `npm audit fix`.

### Known limitations

- Environments are built and staged but the viewer does not yet load one
  (R2-41); the LOD0 triangle minimum is still met by flat subdivision
  (R2-42). Both remain open and tracked in PROGRESS.md.

### Added

- OpenAPI 3.1 generated from the live route table (191+ operations, session /
  CSRF / bearer security schemes), served at `/api/docs`, with route-coverage,
  phantom-operation and snapshot-drift tests.
- Generated completion matrix (`COMPLETION.md`) driven by the append-only
  evidence ledger; `npx tsx scripts/completion-check.ts` verifies every cited
  level.
- Organization-scoped tenancy record in ARCHITECTURE_DECISIONS (AD-17/18) and
  an honest retroactive FOUNDATION_AUDIT.md.
- Hardened legacy scanner: reads every tracked text file, separator-tolerant
  terms, planted-term self-test.
- Compose install path rework (the v1.1.1 candidate): the guide writes
  `COMPOSE_FILE` into `.env` and every documented command is a bare
  `docker compose`; the `status` profile host port is `VOLTLINK_STATUS_PORT`;
  worker/scheduler healthchecks verify real heartbeats and fail without
  `REDIS_URL`; the CI image job runs the guide's marked blocks through
  `scripts/install-doc-run.mjs` under `env -i` with printed substitutions.

### Removed

- `/api/v1/exports` users-router alias (use `/api/v1/users/export`).
- Legacy `docker/Dockerfile` from the foundation project and the duplicate
  root `LICENSE` (only `LICENSE.md` remains).

### Changed

- Renamed every technical identifier from the old spelling `voltlank` to `voltlink` (packages, image, database role and name, SQL functions, metrics, Docker user, entrypoint and healthcheck binaries, theme ids, export filenames, env prefix `VOLTLINK_`). The old database objects (`voltlank_ensure_partition`, `voltlank_migrations`) are dropped by the rename migration. Stored themes are normalized to the new ids. This is a breaking change for anyone scraping the old metric names or pinning old volume names; see UPGRADING.md.
- **Breaking (v1.1.1 candidate, compose):** the install commands are now bare
  `docker compose` driven by `COMPOSE_FILE=compose.production.yml` in `.env`
  (scripts that pass `-f compose.production.yml` keep working, but the docs
  and the CI runner use the `.env` form); `docker-compose.yml` sets the
  project name `voltlink` so folders not named `voltlink` no longer start an
  empty `<folder>_pgdata` volume; the dev overlay publishes no ports and is
  validated only as the documented entry-point chain; `.env.example` no
  longer pins `VOLTLINK_IMAGE_TAG`. See UPGRADING.md.

## [1.0.0] — 2026-10-27

### Added

- **Telemetry**: live vehicle state, sleep-aware polling, partitioned
  telemetry storage, auto-detected drives and charging sessions.
- **Controls**: full command lifecycle
  (`queued → submitted → accepted → confirmed` with
  `failed/rejected/unsupported/timed_out/canceled`), high-risk step-up auth,
  kill switches, rate limits, audit trail.
- **Providers**: official Tesla Fleet API adapter, optional Tessie adapter,
  deterministic DemoProvider, scriptable MockProvider; encrypted credential
  store; readiness diagnostics.
- **Auth**: Argon2id passwords, email verification, TOTP, WebAuthn passkeys,
  session management + revocation, CSRF protection, rate limiting.
- **Analytics**: drives + totals, charging + cost rules (flat/TOU/location),
  battery health, efficiency, charging behaviour, CSV/JSON exports.
- **Automations**: 17 triggers, conditions, actions (notify, webhook,
  incident, report, vehicle command), cooldowns, dry-run, execution history.
- **Notifications**: 8 channels (in-app, email, push, webhook, ntfy, Gotify,
  Discord, Teams) with per-channel preferences.
- **Fleet**: groups, drivers, departments, cost centers, assignments,
  maintenance, fleet report.
- **Status platform**: 16 components, incidents + updates, maintenance
  windows, uptime, public page, RSS, SVG badge, subscriptions.
- **Web**: 5 themes (incl. high-contrast and colorblind-safe), SSE realtime
  with polling fallback, state-aware WebGL showroom with Blender-generated
  GLB assets (5 vehicle classes + LODs), offline fictional map, presentation
  mode, onboarding.
- **Ops**: multi-role Docker image, dev + production compose stacks, GHCR
  publishing (`latest`, `v1.0.0`, commit SHA), CI with E2E, asset validation,
  audit + Trivy + SBOM.
- **Privacy**: privacy zones, configurable retention, full export, permanent
  deletion.
- **Docs**: full documentation suite + OpenAPI spec.

### Security

- Provider credentials envelope-encrypted (AES-256-GCM, wrapped DEK,
  versioned keys).
- Boot-time refusal of placeholder secrets.

## Notes

- CI gitleaks scans the full history on every push; the first push of a new
  repository has no parent commit for range scans, so any push after the
  initial one is scanned incrementally.
