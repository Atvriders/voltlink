// check:compose — the compose-layer gate for the v1.2.0 install contract.
//
// ONE production file (docker-compose.yml), no .env, no interpolation, no
// secret in the file. This script is structural: `docker compose config` in
// CI stays the authority, and the compose-validate job compares both.
//
// Rules, each of which a previous release violated at least once:
//   - docker-compose.yml contains no `${...}`: a stray .env or shell variable
//     can never silently change a setting;
//   - its app environment carries every ENV_SPEC key and nothing outside
//     ENV_SPEC ∪ the infra keys;
//   - NO secret is in the file: not in the app environment, not in postgres'
//     environment, not in any overlay. The one-shot `secrets` service writes
//     them into the `secrets` volume, postgres reads POSTGRES_PASSWORD_FILE
//     from it, and every serving role mounts it read-only. A download of this
//     file therefore shares no secret with any other install;
//   - it pulls ghcr.io/atvriders/voltlink at exactly the package version and
//     contains no `build:`;
//   - only web (and the optional status profile) publishes a port, and no
//     service publishes while attached only to internal networks;
//   - the shipped settings are the documented ones: PUBLIC_URL placeholder,
//     TRUST_PROXY hop count 1, insecure HTTP off, WebAuthn RP id empty;
//   - compose.production.yml is a shim (name + include) and nothing else;
//   - no overlay introduces `build:`, a new port, or a secret.
import { readFileSync, existsSync } from 'node:fs';

const INSTALL_FILE = 'docker-compose.yml';
const SHIM_FILE = 'compose.production.yml';
const OVERLAYS = [
  'docker-compose.ci.yml',
  'docker-compose.build.yml',
  'docker-compose.dev.yml',
  'docker-compose.tesla-ci.yml',
];
// Compose-layer (infra) values that never go through ENV_SPEC.
const INFRA_ENV = new Set(['VL_ROLE', 'POSTGRES_USER', 'POSTGRES_DB', 'SECRETS_DIR', 'PGDATA_DIR']);
const SECRET_ENV = ['JWT_SECRET', 'VL_MASTER_KEY', 'POSTGRES_PASSWORD', 'DATABASE_URL'];
const SECRETS_TARGET = '/run/voltlink/secrets';

interface Service {
  name: string;
  env: Map<string, string>;
  inheritsAppEnv: boolean;
  volumes: { source: string; target: string; ro: boolean }[];
  ports: { host: string; published: string; target: string }[];
  networks: string[];
  dependsOn: Map<string, string>;
  image?: string;
  restart?: string;
  user?: string;
  build: boolean;
  profiles: string[];
  healthcheck: boolean;
  /** Flow-style list on one line: `entrypoint: ['a', 'b']`. */
  entrypoint: string[];
}

interface Model {
  services: Map<string, Service>;
  appEnv: Map<string, string>;
  networksDeclared: string[];
  internalNets: string[];
  volumesDeclared: string[];
  names: string[];
}

const errors: string[] = [];
const fail = (msg: string) => errors.push(`✖ ${msg}`);

export function parse(src: string): Model {
  const services = new Map<string, Service>();
  const appEnv = new Map<string, string>();
  const networksDeclared: string[] = [];
  const internalNets: string[] = [];
  const volumesDeclared: string[] = [];
  const names: string[] = [];

  let top = '';
  let svc: Service | undefined;
  let section: 'none' | 'environment' | 'volumes' | 'depends_on' | 'ports' | 'profiles' = 'none';
  let inAppAnchor = false;
  let netMember = '';
  let depName = '';

  const ensure = (name: string): Service => {
    let s = services.get(name);
    if (!s) {
      s = {
        name,
        env: new Map(),
        inheritsAppEnv: false,
        volumes: [],
        ports: [],
        networks: [],
        dependsOn: new Map(),
        build: false,
        profiles: [],
        healthcheck: false,
        entrypoint: [],
      };
      services.set(name, s);
    }
    return s;
  };

  for (const raw of src.split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;

    // Top-level keys (column 0).
    const mTop = line.match(/^([A-Za-z_][\w.-]*):\s*(.*)$/);
    if (mTop) {
      top = mTop[1]!;
      svc = undefined;
      section = 'none';
      // `x-voltlink-environment: &app_env` is the one map the roles merge.
      inAppAnchor = top.startsWith('x-') && mTop[2]!.trim() === '&app_env';
      if (top === 'name') names.push(mTop[2]!.trim());
      continue;
    }

    if (inAppAnchor) {
      const m = line.match(/^ {2}([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/);
      if (m) {
        appEnv.set(m[1]!, m[2]!.trim().replace(/^'(.*)'$/, '$1'));
        continue;
      }
    }

    if (top === 'networks') {
      const m = line.match(/^ {2}([\w-]+):\s*$/);
      if (m) {
        networksDeclared.push(m[1]!);
        netMember = m[1]!;
        continue;
      }
      if (netMember && /^\s{4}internal:\s*true\s*$/.test(line)) internalNets.push(netMember);
      continue;
    }
    if (top === 'volumes') {
      const m = line.match(/^ {2}([\w-]+):\s*$/);
      if (m) volumesDeclared.push(m[1]!);
      continue;
    }
    if (top !== 'services') continue;

    // Service header.
    const mSvc = line.match(/^ {2}([a-z][a-z0-9-]*):\s*$/);
    if (mSvc) {
      svc = ensure(mSvc[1]!);
      section = 'none';
      continue;
    }
    if (!svc) continue;

    if (/^\s{4,6}<<:\s*\*app_env\s*$/.test(line)) {
      svc.inheritsAppEnv = true;
      continue;
    }
    if (/^\s{4}<<:\s*\*\w+\s*$/.test(line)) continue; // other service anchors
    // `docker compose run <svc> <cmd>` replaces the command, so a subcommand
    // only survives if the role is pinned here. Flow style on one line keeps
    // this line-based parser honest.
    const mEntry = line.match(/^ {4}entrypoint:\s*\[(.*)\]\s*$/);
    if (mEntry) {
      for (const item of mEntry[1]!.split(',')) {
        const v = item.trim().replace(/^'(.*)'$/, '$1');
        if (v) svc.entrypoint.push(v);
      }
      continue;
    }
    if (/^\s{4}build:/.test(line)) {
      svc.build = true;
      continue;
    }
    if (/^\s{4}healthcheck:/.test(line)) {
      svc.healthcheck = true;
      section = 'none';
      continue;
    }
    const mScalar = line.match(/^ {4}(image|restart|user):\s*(.+)$/);
    if (mScalar) {
      const key = mScalar[1]!;
      const value = mScalar[2]!.trim().replace(/^'(.*)'$/, '$1');
      if (key === 'image') svc.image = value;
      if (key === 'restart') svc.restart = value;
      if (key === 'user') svc.user = value;
      section = 'none';
      continue;
    }
    if (/^ {4}environment:\s*$/.test(line)) {
      section = 'environment';
      continue;
    }
    if (/^ {4}volumes:\s*$/.test(line)) {
      section = 'volumes';
      continue;
    }
    if (/^ {4}ports:\s*$/.test(line)) {
      section = 'ports';
      continue;
    }
    if (/^ {4}depends_on:\s*$/.test(line)) {
      section = 'depends_on';
      continue;
    }
    if (/^ {4}profiles:/.test(line)) {
      section = 'profiles';
      const inline = line.match(/\[(.*)\]/);
      if (inline) {
        for (const p of inline[1]!.split(','))
          svc.profiles.push(p.trim().replace(/^'(.*)'$/, '$1'));
      }
      continue;
    }
    if (/^ {4}networks:\s*\[(.*)\]/.test(line)) {
      const inner = line.match(/\[(.*)\]/)![1]!;
      svc.networks = inner
        .split(',')
        .map((n) => n.trim())
        .filter(Boolean);
      section = 'none';
      continue;
    }
    if (/^ {4}\w/.test(line)) {
      // Any other service key ends the current section.
      section = 'none';
    }

    if (section === 'environment') {
      const m = line.match(/^\s{4,6}([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/);
      if (m && m[2]!.trim() !== '') {
        svc.env.set(m[1]!, m[2]!.trim().replace(/^'(.*)'$/, '$1'));
      } else if (m) {
        section = 'none';
      }
      continue;
    }
    if (section === 'volumes') {
      const m = line.match(/^\s{6}- (\S+)$/);
      if (m) {
        const [source, target, mode] = m[1]!.split(':');
        svc.volumes.push({ source: source!, target: target ?? '', ro: mode === 'ro' });
      }
      continue;
    }
    if (section === 'ports') {
      const m = line.match(/^\s{6}- '([^']+)'$/);
      if (m) {
        const [host, published, target] = m[1]!.split(':');
        svc.ports.push({ host: host!, published: published!, target: target ?? '' });
      }
      continue;
    }
    if (section === 'depends_on') {
      const m = line.match(/^\s{6}([a-z][a-z0-9-]*):\s*$/);
      if (m) {
        depName = m[1]!;
        svc.dependsOn.set(depName, '');
        continue;
      }
      const c = line.match(/^\s{8}condition:\s*(\S+)$/);
      if (c && depName) svc.dependsOn.set(depName, c[1]!);
      continue;
    }
  }

  return { services, appEnv, networksDeclared, internalNets, volumesDeclared, names };
}

function checkInstallFile(src: string, model: Model, pkgVersion: string): void {
  const file = INSTALL_FILE;

  // 1. No interpolation at all.
  const interp = src.split('\n').findIndex((l) => /(?<!\$)\$\{/.test(l));
  if (interp >= 0) {
    fail(`${file}:${interp + 1} uses \${...} interpolation — this file must hold literal values.`);
  }

  // 2. Project name and declared networks/volumes.
  if (!model.names.includes('voltlink')) fail(`${file}: must declare 'name: voltlink'.`);
  for (const net of ['internal', 'egress']) {
    if (!model.networksDeclared.includes(net)) fail(`${file}: network '${net}' is not declared.`);
  }
  if (!model.internalNets.includes('internal'))
    fail(`${file}: network 'internal' must be internal.`);
  if (!model.volumesDeclared.includes('pgdata')) fail(`${file}: volume 'pgdata' is not declared.`);
  if (existsSync('.env.example')) {
    fail('.env.example exists — the install path has no .env; delete it (docs/DOCKER_COMPOSE.md).');
  }
  if (!existsSync('ci/compose.env')) {
    // Expected after the v1.2.0 change: config-only CI calls no longer need a
    // fixture env, because nothing is interpolated. Not an error either way.
  }

  const services = model.services;
  const expected = `ghcr.io/atvriders/voltlink:v${pkgVersion}`;

  for (const [name, svc] of services) {
    if (svc.build)
      fail(`${file}: service '${name}' contains 'build:' — the install path only pulls.`);
    if (svc.inheritsAppEnv && svc.image && svc.image !== expected && !name.startsWith('tesla')) {
      fail(`${file}: service '${name}' uses image '${svc.image}', expected '${expected}'.`);
    }
    // 5. Published ports: web only, plus the optional status profile.
    for (const p of svc.ports) {
      if (!['web', 'status'].includes(name)) {
        fail(`${file}: service '${name}' publishes a host port; only web (and status) may.`);
      }
      if (svc.networks.length > 0 && svc.networks.every((n) => model.internalNets.includes(n))) {
        fail(
          `${file}: service '${name}' publishes ports but joins only internal networks — Docker silently drops the binding.`,
        );
      }
      if (name === 'web' && `${p.host}:${p.published}` !== '0.0.0.0:3110') {
        fail(
          `${file}: web must publish 0.0.0.0:3110 (a connector on another host has to reach it).`,
        );
      }
    }
    if (svc.networks.some((n) => !model.networksDeclared.includes(n))) {
      fail(`${file}: service '${name}' uses an undeclared network.`);
    }
    if (
      !svc.healthcheck &&
      ['migrate', 'web', 'worker', 'scheduler', 'status', 'postgres', 'redis'].includes(name)
    ) {
      fail(`${file}: service '${name}' has no healthcheck (depends_on waits on it).`);
    }
  }

  // 6. No secret in the file, and the volume that stands in for them is wired.
  const pg = services.get('postgres');
  if (!pg) fail(`${file}: no 'postgres' service.`);
  else {
    if (pg.env.get('POSTGRES_PASSWORD')) {
      fail(`${file}: postgres carries POSTGRES_PASSWORD — the password lives in the volume.`);
    }
    if (pg.env.get('POSTGRES_PASSWORD_FILE') !== `${SECRETS_TARGET}/postgres_password`) {
      fail(
        `${file}: postgres must read POSTGRES_PASSWORD_FILE=${SECRETS_TARGET}/postgres_password.`,
      );
    }
    if (pg.dependsOn.get('secrets') !== 'service_completed_successfully') {
      fail(`${file}: postgres must wait for 'secrets' to complete (the password file).`);
    }
    if (!pg.volumes.some((v) => v.source === 'secrets' && v.ro)) {
      fail(`${file}: postgres must mount the secrets volume read-only.`);
    }
  }
  const writer = services.get('secrets');
  if (!writer) fail(`${file}: no 'secrets' service (it creates the volume's contents).`);
  else {
    if (writer.env.get('VL_ROLE') !== 'secrets') {
      fail(`${file}: the secrets service must run with VL_ROLE=secrets.`);
    }
    if (!writer.volumes.some((v) => v.source === 'secrets' && !v.ro)) {
      fail(`${file}: only the secrets service may mount the secrets volume writable.`);
    }
    if (!writer.volumes.some((v) => v.source === 'pgdata' && v.ro)) {
      fail(`${file}: the secrets service needs pgdata read-only to detect an existing database.`);
    }
    // R2-SECRETS/RUN: `docker compose run --rm secrets rotate` is promised in
    // six documents. `run` replaces `command`, so the subcommand would arrive
    // as the entrypoint's first argument — the role — and exit 64 with
    // "unknown role 'rotate'". The role has to be pinned in the entrypoint.
    if (writer.entrypoint.at(-1) !== 'secrets') {
      fail(
        `${file}: the secrets service must pin its role in the entrypoint ` +
          "(entrypoint: ['/usr/bin/tini', '--', '/usr/local/bin/voltlink-entrypoint', 'secrets']), " +
          'so that `docker compose run --rm secrets rotate` reaches the CLI.',
      );
    }
  }
  if (!model.volumesDeclared.includes('secrets')) {
    fail(`${file}: the 'secrets' volume is not declared.`);
  }
  // The image's ENTRYPOINT already runs tini; `init: true` makes Docker's init
  // PID 1 and the image's tini logs a warning in every container (report §6).
  if (/^ {4}init:\s*true\s*$/m.test(src)) {
    fail(`${file}: sets init: true — the image's entrypoint already runs tini.`);
  }

  // 8. The app environment contract.
  const ENV_KEYS = model.appEnv;
  if (ENV_KEYS.size === 0) fail(`${file}: the app environment anchor is empty.`);
  const shipped: Record<string, string> = {
    PUBLIC_URL: 'https://voltlink.example.com',
    TRUST_PROXY: '1',
    VL_ALLOW_INSECURE_HTTP: 'false',
    VL_WEBAUTHN_RP_ID: '',
  };
  for (const [key, want] of Object.entries(shipped)) {
    const got = ENV_KEYS.get(key);
    if (got !== want) {
      fail(`${file}: ${key} must ship as ${JSON.stringify(want)} (got ${JSON.stringify(got)}).`);
    }
  }
  for (const key of SECRET_ENV) {
    const value = ENV_KEYS.get(key);
    if (value) {
      fail(`${file}: ${key} is set in the settings block — no secret may be in this file.`);
    }
  }
  for (const key of ['VL_MASTER_KEYS', 'VL_MASTER_KEY_VERSION']) {
    if (ENV_KEYS.get(key)) {
      fail(
        `${file}: ${key} is set in the settings block — the entrypoint reads it from the volume.`,
      );
    }
  }
  const roles = [...services.values()].filter((s: Service) => s.inheritsAppEnv);
  if (roles.length < 5) fail(`${file}: expected at least 5 roles inheriting the app environment.`);
  for (const role of roles) {
    const unknown = [...role.env.keys()].filter((k) => !ENV_KEYS.has(k) && !INFRA_ENV.has(k));
    if (unknown.length) {
      fail(
        `${file}: role '${role.name}' has keys outside the app environment: ${unknown.join(', ')}`,
      );
    }
    // Every role that authenticates reads the secrets; only the writer may not.
    if (role.name !== 'secrets') {
      if (
        !role.volumes.some((v) => v.source === 'secrets' && v.ro && v.target === SECRETS_TARGET)
      ) {
        fail(
          `${file}: role '${role.name}' must mount the secrets volume read-only at ${SECRETS_TARGET}.`,
        );
      }
      if (role.dependsOn.get('secrets') !== 'service_completed_successfully') {
        fail(`${file}: role '${role.name}' must wait for 'secrets' to complete.`);
      }
    }
  }
}

function checkShim(src: string): void {
  if (!/^ {2}- docker-compose\.yml$/m.test(src)) {
    fail(`${SHIM_FILE}: must include docker-compose.yml (one release only).`);
  }
  if (/^services:/m.test(src)) fail(`${SHIM_FILE}: must not define services — it is a shim.`);
  if (!/^include:/m.test(src)) fail(`${SHIM_FILE}: must declare 'include:'.`);
  if (!/^name: voltlink$/m.test(src)) fail(`${SHIM_FILE}: must declare 'name: voltlink'.`);
}

function checkOverlay(file: string, src: string, known: Set<string>): void {
  // An overlay that *adds* a service is how the reverted secrets volume came
  // back: docker-compose.ci.yml still declared `secrets` after the production
  // file stopped defining it, and the CI stack ran a container whose role no
  // longer existed. Overlays override; they do not extend.
  const declared = [...src.matchAll(/^ {2}([a-z][a-z0-9-]*):\s*$/gm)].map((m) => m[1]!);
  for (const name of declared) {
    if (!known.has(name)) {
      fail(
        `${file}: defines service '${name}', which the production file does not — overlays override, never add.`,
      );
    }
  }
  if (/^\s{4}build:/m.test(src) && !file.includes('build')) {
    fail(`${file}: introduces 'build:' outside the build overlay.`);
  }
  for (const key of SECRET_ENV) {
    if (new RegExp(`^\\s{4,6}${key}:\\s*\\S`, 'm').test(src)) {
      fail(`${file}: sets ${key} — overlays must not carry secrets.`);
    }
  }
  if (/^\s{4}ports:/m.test(src)) fail(`${file}: publishes a port; only the production file may.`);
}

async function main(): Promise<void> {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
  const installSrc = readFileSync(INSTALL_FILE, 'utf8');
  const model = parse(installSrc);
  checkInstallFile(installSrc, model, pkg.version);

  if (!existsSync(SHIM_FILE)) fail(`${SHIM_FILE} is missing (compatibility shim).`);
  else checkShim(readFileSync(SHIM_FILE, 'utf8'));

  const ENV_KEYS = await import('../apps/api/src/core/env-spec').then((m) => new Set(m.ENV_KEYS));
  // Present only through the secrets volume / assembled by the entrypoint.
  const injected = new Set([
    'DATABASE_URL',
    'JWT_SECRET',
    'VL_MASTER_KEY',
    'VL_MASTER_KEYS',
    'VL_MASTER_KEY_VERSION',
  ]);
  const missing = [...ENV_KEYS].filter((k) => !injected.has(k) && !model.appEnv.has(k));
  if (missing.length) fail(`${INSTALL_FILE}: app environment is missing: ${missing.join(', ')}`);

  const knownServices = new Set(model.services.keys());
  for (const overlay of OVERLAYS) {
    if (existsSync(overlay)) checkOverlay(overlay, readFileSync(overlay, 'utf8'), knownServices);
  }

  if (errors.length) {
    for (const e of errors) console.error(e);
    process.exit(1);
  }
  console.log(
    '✓ compose contract holds: one production file, no interpolation, no secret ' +
      'in any file, secrets volume wired to every role, pinned image, shim and overlays in shape.',
  );
}

if (process.argv[1] && /check-compose/.test(process.argv[1])) void main();
